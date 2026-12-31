/**
 * Per-run local control bridge between parent runner daemon and isolated child `dsh` process.
 * POSIX binds a `0o600` Unix domain socket inside the transient run dir; Windows binds `127.0.0.1:0`.
 * Authenticates callers with constant-time Bearer token comparison and signs outbound requests
 * with the runner's Ed25519 private key + per-run lease token so long-term secrets never enter child env.
 */

import { createHash, createPrivateKey, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, createReadStream, createWriteStream, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  API,
  createDeviceProof,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  RUNNER_ID_HEADER,
  RUNNER_LEASE_HEADER,
  RUNNER_PROOF_HEADER,
} from '@dsmatrix/protocol'
import { normalizeAndValidateArtifactRelPath } from './control-bridge-http.ts'
import { extractAssistantReplyFromEventsJson } from './reply-extract.ts'

const SAFE_APPROVAL_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u

function decodeSafeApprovalId(raw: string): string | undefined {
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return undefined
  }
  return SAFE_APPROVAL_ID_RE.test(decoded) ? decoded : undefined
}

export interface ControlBridgeOptions {
  runDir: string
  runId: string
  runnerId: string
  privateKeyPem: string
  leaseToken: string
  serverUrl: string
  fetchImpl?: typeof fetch
}

export interface ControlBridgeHandle {
  readonly socketEndpoint: string
  readonly token: string
  getFinalAssistantReplyText(): string | undefined
  close(): Promise<void>
}

interface StreamingRequestInit extends RequestInit {
  duplex?: 'half'
}

const MAX_EVENTS_BODY_BYTES = 4 * 1024 * 1024
const MAX_ARTIFACT_BODY_BYTES = 100 * 1024 * 1024
const UPSTREAM_TIMEOUT_MS = 30_000

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolveReq, rejectReq) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      rejectReq(err)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      total += chunk.byteLength
      if (total > maxBytes) {
        req.pause()
        finishReject(new Error('payload_too_large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolveReq(Buffer.concat(chunks))
    })
    req.once('close', () => {
      if (!settled && !req.complete) {
        finishReject(new Error('client_closed'))
      }
    })
    req.on('error', (err) => finishReject(err))
  })
}

async function streamBodyToTempFile(
  req: IncomingMessage,
  tmpFile: string,
  maxBytes: number,
): Promise<{ sha256: string; byteLength: number }> {
  const hasher = createHash('sha256')
  let total = 0
  const meter = new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.byteLength
      if (total > maxBytes) {
        callback(new Error('payload_too_large'))
        return
      }
      hasher.update(buf)
      callback(null, buf)
    },
  })
  const writer = createWriteStream(tmpFile, { mode: 0o600 })
  await pipeline(req, meter, writer)
  return { sha256: hasher.digest('hex'), byteLength: total }
}

function decodeRelPathHeader(raw: string | string[] | undefined): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    return decodeURIComponent(raw.trim())
  } catch {
    return raw.trim()
  }
}

function constantTimeBearerMatch(headerValue: string | undefined, expectedToken: string): boolean {
  if (typeof headerValue !== 'string' || !headerValue.startsWith('Bearer ')) return false
  const provided = Buffer.from(headerValue.slice(7), 'utf8')
  const expected = Buffer.from(expectedToken, 'utf8')
  if (provided.byteLength !== expected.byteLength) return false
  return timingSafeEqual(provided, expected)
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(body.byteLength),
  })
  res.end(body)
}

export async function startControlBridge(options: ControlBridgeOptions): Promise<ControlBridgeHandle> {
  const token = randomBytes(32).toString('base64url')
  const baseUrl = options.serverUrl.replace(/\/+$/, '')
  const doFetch = options.fetchImpl ?? fetch
  const privateKey = createPrivateKey(options.privateKeyPem)
  const bridgeAbort = new AbortController()
  const runTmpDir = join(options.runDir, 'tmp')
  mkdirSync(runTmpDir, { recursive: true, mode: 0o700 })

  const useUnixSocket = process.platform !== 'win32'
  let tempSocketDir: string | undefined
  let socketPath: string | undefined
  if (useUnixSocket) {
    const candidate = join(options.runDir, 'bridge.sock')
    if (Buffer.byteLength(candidate, 'utf8') < 100) {
      socketPath = candidate
    } else {
      // macOS sun_path is capped at 104 bytes; fall back to a short 0o700 dir under /tmp.
      const shortBase = process.platform === 'darwin' ? '/tmp' : tmpdir()
      tempSocketDir = mkdtempSync(join(shortBase, 'dsm-'))
      chmodSync(tempSocketDir, 0o700)
      socketPath = join(tempSocketDir, 'b.sock')
    }
    rmSync(socketPath, { force: true })
  }

  const upstreamSignal = (): AbortSignal => AbortSignal.any([bridgeAbort.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)])
  const createdApprovalIds = new Set<string>()
  let finalAssistantReplyText: string | undefined

  const server = http.createServer((req, res) => {
    void (async () => {
      if (!constantTimeBearerMatch(req.headers.authorization, token)) {
        req.resume()
        sendJson(res, 401, { error: 'unauthorized' })
        return
      }
      const reqUrl = new URL(req.url ?? '/', 'http://localhost')
      if (req.method === 'POST' && reqUrl.pathname === '/events') {
        const raw = await readBody(req, MAX_EVENTS_BODY_BYTES)
        const text = raw.toString('utf8')
        const extracted = extractAssistantReplyFromEventsJson(text)
        if (extracted !== undefined) finalAssistantReplyText = extracted
        const pathWithQuery = `${API.runnerRuns}/${encodeURIComponent(options.runId)}/events`
        const proof = createDeviceProof(privateKey, 'POST', pathWithQuery, Date.now(), text)
        const upstream = await doFetch(baseUrl + pathWithQuery, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
            [RUNNER_ID_HEADER]: options.runnerId,
            [RUNNER_PROOF_HEADER]: proof,
            [RUNNER_LEASE_HEADER]: options.leaseToken,
          },
          body: text,
          signal: upstreamSignal(),
        })
        const respText = await upstream.text()
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') ?? 'application/json',
        })
        res.end(respText)
        return
      }
      if (req.method === 'POST' && reqUrl.pathname === '/artifacts') {
        const queryRelPath = reqUrl.searchParams.get('relPath')
        const headerRelPath = decodeRelPathHeader(req.headers['x-artifact-rel-path'])
        if (queryRelPath !== null && headerRelPath !== undefined && queryRelPath !== headerRelPath) {
          req.resume()
          sendJson(res, 400, { error: 'invalid_artifact_path' })
          return
        }
        const relPath = normalizeAndValidateArtifactRelPath((queryRelPath ?? headerRelPath ?? '').trim())
        if (relPath === undefined) {
          req.resume()
          sendJson(res, 400, { error: 'invalid_artifact_path' })
          return
        }
        const tmpFile = join(runTmpDir, `.bridge-art-${randomBytes(8).toString('hex')}`)
        try {
          const { sha256: computedSha, byteLength } = await streamBodyToTempFile(req, tmpFile, MAX_ARTIFACT_BODY_BYTES)
          const providedSha = typeof req.headers['x-dsmatrix-content-sha256'] === 'string'
            ? req.headers['x-dsmatrix-content-sha256'].trim().toLowerCase()
            : computedSha
          if (providedSha !== computedSha) {
            sendJson(res, 400, { error: 'sha256_mismatch' })
            return
          }
          const contentType = typeof req.headers['content-type'] === 'string'
            ? req.headers['content-type']
            : 'application/octet-stream'
          const pathWithQuery = `${API.runnerRuns}/${encodeURIComponent(options.runId)}/artifacts?relPath=${encodeURIComponent(relPath)}`
          // Streaming server route binds pathWithQuery (including relPath) + x-dsmatrix-content-sha256.
          const proof = createDeviceProof(privateKey, 'POST', pathWithQuery, Date.now(), computedSha)
          const fileStream = createReadStream(tmpFile)
          const init: StreamingRequestInit = {
            method: 'POST',
            headers: {
              'content-type': contentType,
              'content-length': String(byteLength),
              'x-artifact-rel-path': encodeURIComponent(relPath),
              'x-dsmatrix-content-sha256': computedSha,
              [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
              [RUNNER_ID_HEADER]: options.runnerId,
              [RUNNER_PROOF_HEADER]: proof,
              [RUNNER_LEASE_HEADER]: options.leaseToken,
            },
            body: Readable.toWeb(fileStream) as ReadableStream<Uint8Array>,
            duplex: 'half',
            signal: upstreamSignal(),
          }
          const upstream = await doFetch(baseUrl + pathWithQuery, init)
          const respText = await upstream.text()
          res.writeHead(upstream.status, {
            'content-type': upstream.headers.get('content-type') ?? 'application/json',
          })
          res.end(respText)
          return
        } finally {
          rmSync(tmpFile, { force: true })
        }
      }
      if (req.method === 'POST' && reqUrl.pathname === '/approvals/screenshot') {
        const raw = await readBody(req, 10 * 1024 * 1024)
        const digest = createHash('sha256').update(raw).digest('hex')
        const pathWithQuery = `${API.runnerRuns}/${encodeURIComponent(options.runId)}/approvals/screenshot`
        const proof = createDeviceProof(privateKey, 'POST', pathWithQuery, Date.now(), digest)
        const upstream = await doFetch(baseUrl + pathWithQuery, {
          method: 'POST',
          headers: {
            'content-type': 'image/png',
            'x-dsmatrix-content-sha256': digest,
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
            [RUNNER_ID_HEADER]: options.runnerId,
            [RUNNER_PROOF_HEADER]: proof,
            [RUNNER_LEASE_HEADER]: options.leaseToken,
          },
          body: new Uint8Array(raw),
          signal: upstreamSignal(),
        })
        const respText = await upstream.text()
        res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' })
        res.end(respText)
        return
      }
      if (req.method === 'POST' && reqUrl.pathname === '/approvals') {
        const raw = await readBody(req, 64 * 1024)
        const text = raw.toString('utf8')
        const pathWithQuery = `${API.runnerRuns}/${encodeURIComponent(options.runId)}/approvals`
        const proof = createDeviceProof(privateKey, 'POST', pathWithQuery, Date.now(), text)
        const upstream = await doFetch(baseUrl + pathWithQuery, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
            [RUNNER_ID_HEADER]: options.runnerId,
            [RUNNER_PROOF_HEADER]: proof,
            [RUNNER_LEASE_HEADER]: options.leaseToken,
          },
          body: text,
          signal: upstreamSignal(),
        })
        const respText = await upstream.text()
        if (upstream.ok) {
          let parsed: { id?: unknown } | undefined
          try {
            parsed = JSON.parse(respText) as { id?: unknown }
          } catch (_invalidRespJson) {
            // Non-JSON response does not register an approval id.
          }
          if (typeof parsed?.id === 'string' && SAFE_APPROVAL_ID_RE.test(parsed.id)) {
            createdApprovalIds.add(parsed.id)
          }
        }
        res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' })
        res.end(respText)
        return
      }
      const aprDecideMatch = /^\/approvals\/([^/]+)\/decision$/u.exec(reqUrl.pathname)
      if (req.method === 'POST' && aprDecideMatch !== null) {
        const approvalId = decodeSafeApprovalId(aprDecideMatch[1] ?? '')
        if (approvalId === undefined) {
          req.resume()
          sendJson(res, 400, { error: 'invalid_approval_id' })
          return
        }
        const raw = await readBody(req, 16 * 1024)
        const text = raw.toString('utf8')
        let parsedDecision: Record<string, unknown>
        try {
          const val: unknown = JSON.parse(text)
          if (val === null || typeof val !== 'object' || Array.isArray(val)) throw new Error('bad_json')
          parsedDecision = val as Record<string, unknown>
        } catch {
          sendJson(res, 400, { error: 'invalid_json' })
          return
        }
        // Headless child processes may only cancel approvals created by this run, never approve or resume them.
        if (parsedDecision['action'] !== 'cancel' || !createdApprovalIds.has(approvalId)) {
          sendJson(res, 403, { error: 'approval_decision_forbidden' })
          return
        }
        const sanitizedBody = JSON.stringify({
          action: 'cancel',
          ...(typeof parsedDecision['note'] === 'string' ? { note: parsedDecision['note'] } : {}),
        })
        const pathWithQuery = `${API.runnerRuns}/${encodeURIComponent(options.runId)}/approvals/${encodeURIComponent(approvalId)}/decision`
        const proof = createDeviceProof(privateKey, 'POST', pathWithQuery, Date.now(), sanitizedBody)
        const upstream = await doFetch(baseUrl + pathWithQuery, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
            [RUNNER_ID_HEADER]: options.runnerId,
            [RUNNER_PROOF_HEADER]: proof,
            [RUNNER_LEASE_HEADER]: options.leaseToken,
          },
          body: sanitizedBody,
          signal: upstreamSignal(),
        })
        const respText = await upstream.text()
        res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' })
        res.end(respText)
        return
      }
      const aprGetMatch = /^\/approvals\/([^/]+)$/u.exec(reqUrl.pathname)
      if (req.method === 'GET' && aprGetMatch !== null) {
        const approvalId = decodeSafeApprovalId(aprGetMatch[1] ?? '')
        if (approvalId === undefined) {
          sendJson(res, 400, { error: 'invalid_approval_id' })
          return
        }
        const waitMsRaw = reqUrl.searchParams.get('waitMs')
        const waitMs = waitMsRaw !== null && /^\d+$/u.test(waitMsRaw) ? Number(waitMsRaw) : undefined
        const qs = waitMs !== undefined && Number.isSafeInteger(waitMs) ? `?waitMs=${String(waitMs)}` : ''
        const pathWithQuery = `${API.runnerRuns}/${encodeURIComponent(options.runId)}/approvals/${encodeURIComponent(approvalId)}${qs}`
        const proof = createDeviceProof(privateKey, 'GET', pathWithQuery, Date.now(), '')
        const upstream = await doFetch(baseUrl + pathWithQuery, {
          method: 'GET',
          headers: {
            [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
            [RUNNER_ID_HEADER]: options.runnerId,
            [RUNNER_PROOF_HEADER]: proof,
            [RUNNER_LEASE_HEADER]: options.leaseToken,
          },
          signal: upstreamSignal(),
        })
        const respText = await upstream.text()
        res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' })
        res.end(respText)
        return
      }
      const browserMatch = /^\/browser\/(navigate|interact|screenshot|close)$/u.exec(reqUrl.pathname)
      if (req.method === 'POST' && browserMatch !== null) {
        const raw = await readBody(req, 256 * 1024)
        const text = raw.toString('utf8')
        const action = browserMatch[1] as 'navigate' | 'interact' | 'screenshot' | 'close'
        const pathMap = {
          navigate: API.browserNavigate,
          interact: API.browserInteract,
          screenshot: API.browserScreenshot,
          close: API.browserClose,
        } as const
        const pathWithQuery = pathMap[action]
        const proof = createDeviceProof(privateKey, 'POST', pathWithQuery, Date.now(), text)
        const ac = new AbortController()
        const onResClose = (): void => {
          if (!res.writableEnded) ac.abort()
        }
        res.once('close', onResClose)
        let respText: string
        let status: number
        let contentType: string
        try {
          const upstream = await doFetch(baseUrl + pathWithQuery, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
              [RUNNER_ID_HEADER]: options.runnerId,
              [RUNNER_PROOF_HEADER]: proof,
              [RUNNER_LEASE_HEADER]: options.leaseToken,
            },
            body: text,
            signal: AbortSignal.any([bridgeAbort.signal, ac.signal, AbortSignal.timeout(45_000)]),
          })
          status = upstream.status
          contentType = upstream.headers.get('content-type') ?? 'application/json'
          respText = await upstream.text()
        } finally {
          res.removeListener('close', onResClose)
        }
        res.writeHead(status, { 'content-type': contentType })
        res.end(respText)
        return
      }
      req.resume()
      sendJson(res, 404, { error: 'not_found' })
    })().catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err)
      if (!res.headersSent) {
        if (message === 'payload_too_large') res.setHeader('connection', 'close')
        sendJson(res, message === 'payload_too_large' ? 413 : 502, { error: message })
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
          rejectListen(new Error('unexpected TCP listener address'))
          return
        }
        resolveListen(`http://127.0.0.1:${String(addr.port)}`)
      })
    }
  })

  return {
    socketEndpoint,
    token,
    getFinalAssistantReplyText: () => finalAssistantReplyText,
    close: async () => {
      bridgeAbort.abort()
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeIdleConnections?.()
      })
      if (socketPath !== undefined) rmSync(socketPath, { force: true })
      if (tempSocketDir !== undefined) rmSync(tempSocketDir, { recursive: true, force: true })
    },
  }
}
