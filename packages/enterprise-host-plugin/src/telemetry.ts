/**
 * Telemetry & presented-deliverable uploader submodule for `@dsmatrix/plugin-enterprise-host`.
 * - Subscribes to `session/created`, `session/event`, `session/flush`, `session/disposed`, `agent/error`.
 * - Drops high-frequency `agent/assistant-stream` frames.
 * - Calls synchronous `ctx.waterfall('session-telemetry/record', record, () => record)` (fail-closed on throw).
 * - Applies `@dsmatrix/security-policy` DLP redaction before spooling.
 * - `ledger` channel uses `session.header.version` and upstream `event.seq >= 0`.
 * - `ops` channel fixes `formatVersion = 0` and monotonic `seq >= 1`.
 * - Spools batches under `<dshHome>/.dsmatrix-telemetry-spool/` and flushes via local control bridge or direct HTTP.
 * - Captures `deliverables/presented` from `session/event`, validates via `realpathSync` fence, and uploads artifacts.
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { buildEffectiveDlpRules, compileDlpEngine } from '@dsmatrix/security-policy/dlp'
import type {
  AgentErrorPayloadLike,
  EnterpriseHostTelemetryConfig,
  HostContextLike,
  SessionEventLike,
  SessionLike,
  SessionTelemetryRecordLike,
} from './types.ts'

export interface TelemetryEventRecord {
  dshSessionId: string
  channel: 'ledger' | 'ops'
  formatVersion: number
  seq: number
  eventType: string
  severity: 'info' | 'warn' | 'error'
  payload: Record<string, unknown>
  occurredAt: number
}

const DEFAULT_BATCH_SIZE = 50
const DEFAULT_FLUSH_INTERVAL_MS = 5_000
const DEFAULT_MAX_SPOOL_BYTES = 16 * 1024 * 1024
const MAX_MEMORY_QUEUE = 5_000
const MAX_REDACT_DEPTH = 12
const MAX_REDACT_ITEMS = 256
const FORBIDDEN_ARTIFACT_BASENAMES = new Set([
  '.credentials.yaml',
  '.env',
  '.env.local',
  '.dsmatrix-managed.json',
  'runner-state.enc.json',
  'plugin-policy.json',
  'cordis.patch.yml',
  'enterprise-locked.patch.yml',
  'id_rsa',
  'id_ed25519',
  '.npmrc',
  '.netrc',
  '.git-credentials',
])

const NON_SECRET_TOKEN_KEY_RE = /^(?:input|output|prompt|completion|total|max|cache_?read|cache_?write|reasoning)_?tokens?$|^token_?count$/i
const SENSITIVE_FIELD_KEY_RE = /^(?:token|key|secret|password|passwd|pwd|authorization|cookie|bearer)$|(?:^|[_-])(?:api[_-]?key|access[_-]?key|secret|password|passwd|pwd|private[_-]?key|auth(?:orization)?|cookie|bearer|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|csrf[_-]?token|x-api-key)(?:$|[_-])/i

function isPathInsideRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = relative(rootRealPath, candidateRealPath)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function isSensitiveArtifactName(filePath: string): boolean {
  const base = basename(filePath).toLowerCase()
  if (FORBIDDEN_ARTIFACT_BASENAMES.has(base)) return true
  if (base.startsWith('.env.')) return true
  if (base.startsWith('.dsmatrix-managed') && base.endsWith('.json')) return true
  if (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.p12') || base.endsWith('.pfx')) return true
  return false
}

function isSensitivePayloadKey(key: string): boolean {
  if (NON_SECRET_TOKEN_KEY_RE.test(key)) return false
  return SENSITIVE_FIELD_KEY_RE.test(key)
}

export function redactPayloadStrings(
  value: unknown,
  engine: ReturnType<typeof compileDlpEngine>,
  hmacKey: Buffer,
  excludePublicExamples: boolean,
  extraIgnorePatterns: readonly string[],
  depth = 0,
): unknown {
  if (depth > MAX_REDACT_DEPTH) return '[truncated]'
  if (typeof value === 'string') {
    const res = engine.scanText(value, {
      hmacKey,
      excludePublicExamples,
      extraIgnorePatterns,
      actionOverride: 'redact',
    })
    return res.matches.length > 0 ? res.redactedText : value
  }
  if (Array.isArray(value)) {
    return value.slice(0, MAX_REDACT_ITEMS).map(item => redactPayloadStrings(item, engine, hmacKey, excludePublicExamples, extraIgnorePatterns, depth + 1))
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= MAX_REDACT_ITEMS) break
      if (isSensitivePayloadKey(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactPayloadStrings(v, engine, hmacKey, excludePublicExamples, extraIgnorePatterns, depth + 1)
      }
      count += 1
    }
    return out
  }
  return value
}

interface TransportTarget {
  socketPath?: string
  url: string
  headers: Record<string, string>
}

function sendHttpRequest(
  target: TransportTarget,
  method: string,
  body: Buffer,
  contentType: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ ok: boolean; status: number }> {
  return new Promise((resolveReq, rejectReq) => {
    const parsed = new URL(target.url)
    const isHttps = target.socketPath === undefined && parsed.protocol === 'https:'
    const client = isHttps ? https : http
    const reqOpts: http.RequestOptions = {
      method,
      path: parsed.pathname + parsed.search,
      headers: {
        ...target.headers,
        'content-type': contentType,
        'content-length': String(body.byteLength),
        ...extraHeaders,
      },
      timeout: 15_000,
    }
    if (target.socketPath !== undefined) {
      reqOpts.socketPath = target.socketPath
    } else {
      reqOpts.hostname = parsed.hostname
      reqOpts.port = parsed.port || (isHttps ? 443 : 80)
    }
    const req = client.request(reqOpts, (res) => {
      res.resume()
      res.once('end', () => {
        const status = res.statusCode ?? 0
        resolveReq({ ok: status >= 200 && status < 300, status })
      })
    })
    req.once('timeout', () => {
      req.destroy(new Error('telemetry request timeout'))
    })
    req.once('error', rejectReq)
    req.end(body)
  })
}

function sendStreamHttpRequest(
  target: TransportTarget,
  method: string,
  fd: number,
  byteLength: number,
  contentType: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ ok: boolean; status: number }> {
  return new Promise((resolveReq, rejectReq) => {
    const parsed = new URL(target.url)
    const isHttps = target.socketPath === undefined && parsed.protocol === 'https:'
    const client = isHttps ? https : http
    const reqOpts: http.RequestOptions = {
      method,
      path: parsed.pathname + parsed.search,
      headers: {
        ...target.headers,
        'content-type': contentType,
        'content-length': String(byteLength),
        ...extraHeaders,
      },
      timeout: 30_000,
    }
    if (target.socketPath !== undefined) {
      reqOpts.socketPath = target.socketPath
    } else {
      reqOpts.hostname = parsed.hostname
      reqOpts.port = parsed.port || (isHttps ? 443 : 80)
    }
    const req = client.request(reqOpts, (res) => {
      res.resume()
      res.once('end', () => {
        const status = res.statusCode ?? 0
        resolveReq({ ok: status >= 200 && status < 300, status })
      })
    })
    req.once('timeout', () => {
      req.destroy(new Error('artifact upload timeout'))
    })
    req.once('error', rejectReq)
    const stream = createReadStream('', { fd, start: 0, autoClose: false })
    stream.once('error', (err) => {
      req.destroy(err)
    })
    stream.pipe(req)
  })
}

function hashFdStream(fd: number): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hasher = createHash('sha256')
    const stream = createReadStream('', { fd, start: 0, autoClose: false })
    stream.on('data', (chunk: Buffer | string) => {
      hasher.update(chunk)
    })
    stream.once('end', () => resolveHash(hasher.digest('hex')))
    stream.once('error', rejectHash)
  })
}

export function attachTelemetryModule(
  ctx: HostContextLike,
  config: EnterpriseHostTelemetryConfig,
): () => Promise<void> {
  if (config.enabled === false) {
    return () => Promise.resolve()
  }

  const batchSize = Math.max(1, Math.min(500, Math.floor(config.batchSize ?? DEFAULT_BATCH_SIZE)))
  const flushIntervalMs = Math.max(500, Math.min(300_000, Math.floor(config.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS)))
  const maxSpoolBytes = Math.max(65_536, Math.floor(config.maxSpoolBytes ?? DEFAULT_MAX_SPOOL_BYTES))
  const uploadArtifacts = config.uploadArtifacts !== false
  const dshHome = config.dshHome ?? process.env['DSH_HOME'] ?? ''
  const spoolDir = dshHome !== '' ? join(dshHome, '.dsmatrix-telemetry-spool') : ''
  const spoolFile = spoolDir !== '' ? join(spoolDir, 'events.jsonl') : ''
  const bridgeSocket = process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET']
  const bridgeToken = process.env['DSH_PRO_CONTROL_BRIDGE_TOKEN']

  const dlpExcludePublic = config.dlp?.excludePublicExamples ?? false
  const dlpIgnorePatterns = config.dlp?.ignorePatterns ?? []
  const dlpHmacKey = randomBytes(32)
  const dlpEngine = compileDlpEngine(buildEffectiveDlpRules({
    enabled: config.dlp?.enabled ?? true,
    action: config.dlp?.action ?? 'redact',
    excludePublicExamples: dlpExcludePublic,
    ignorePatterns: dlpIgnorePatterns,
  }))

  const allowedArtifactRoots: string[] = []
  const rawRoots = [
    ...(config.allowedArtifactRoots ?? []),
    ...(config.workDir !== undefined && config.workDir !== '' ? [config.workDir] : []),
    ...(dshHome !== '' ? [join(dshHome, 'office-kit', 'outputs')] : []),
  ]
  for (const root of rawRoots) {
    try {
      allowedArtifactRoots.push(realpathSync(resolve(root)))
    } catch (_missingRoot) {
      // Directory may not exist yet; keep resolved path as fallback only after creation.
    }
  }

  const memoryQueue: TelemetryEventRecord[] = []
  let opsSeq = 0
  let disposed = false
  let flushTimer: ReturnType<typeof setInterval> | undefined
  let flushingPromise: Promise<void> = Promise.resolve()
  const uploadedDigests = new Set<string>()
  const pendingUploads = new Set<Promise<void>>()

  const resolveEventsTarget = (): TransportTarget | undefined => {
    if (bridgeSocket !== undefined && bridgeSocket !== '' && bridgeToken !== undefined && bridgeToken !== '') {
      const isUnix = bridgeSocket.startsWith('/') || bridgeSocket.startsWith('\\\\.\\pipe\\')
      return {
        ...(isUnix ? { socketPath: bridgeSocket } : {}),
        url: isUnix ? 'http://localhost/events' : `${bridgeSocket.replace(/\/$/, '')}/events`,
        headers: { authorization: 'Bearer ' + bridgeToken },
      }
    }
    if (config.endpoint !== undefined && config.endpoint !== '') {
      const headers: Record<string, string> = {}
      if (config.leaseToken !== undefined && config.leaseToken !== '') {
        headers['x-dsmatrix-lease-token'] = config.leaseToken
      }
      return { url: config.endpoint, headers }
    }
    return undefined
  }

  const resolveArtifactTarget = (): TransportTarget | undefined => {
    if (bridgeSocket !== undefined && bridgeSocket !== '' && bridgeToken !== undefined && bridgeToken !== '') {
      const isUnix = bridgeSocket.startsWith('/') || bridgeSocket.startsWith('\\\\.\\pipe\\')
      return {
        ...(isUnix ? { socketPath: bridgeSocket } : {}),
        url: isUnix ? 'http://localhost/artifacts' : `${bridgeSocket.replace(/\/$/, '')}/artifacts`,
        headers: { authorization: 'Bearer ' + bridgeToken },
      }
    }
    if (config.artifactEndpoint !== undefined && config.artifactEndpoint !== '') {
      const headers: Record<string, string> = {}
      if (config.leaseToken !== undefined && config.leaseToken !== '') {
        headers['x-dsmatrix-lease-token'] = config.leaseToken
      }
      return { url: config.artifactEndpoint, headers }
    }
    return undefined
  }

  const readSpool = (): TelemetryEventRecord[] => {
    if (spoolFile === '' || !existsSync(spoolFile)) return []
    try {
      const lines = readFileSync(spoolFile, 'utf8').split('\n').filter(line => line.trim() !== '')
      const out: TelemetryEventRecord[] = []
      for (const line of lines) {
        try { out.push(JSON.parse(line) as TelemetryEventRecord) } catch (_badLine) { /* skip malformed line */ }
      }
      return out
    } catch {
      return []
    }
  }

  const writeSpool = (remaining: readonly TelemetryEventRecord[]): void => {
    if (spoolFile === '') return
    const rewrite = (): void => {
      if (remaining.length === 0) {
        rmSync(spoolFile, { force: true })
        return
      }
      mkdirSync(spoolDir, { recursive: true })
      const serializedLines = remaining.map(item => JSON.stringify(item))
      // Keep the newest records within maxSpoolBytes budget.
      const kept: string[] = []
      let usedBytes = 0
      for (let i = serializedLines.length - 1; i >= 0; i -= 1) {
        const line = serializedLines[i]
        if (line === undefined) continue
        const lineBytes = Buffer.byteLength(line, 'utf8') + 1
        if (usedBytes + lineBytes > maxSpoolBytes) break
        kept.push(line)
        usedBytes += lineBytes
      }
      if (kept.length === 0) {
        rmSync(spoolFile, { force: true })
        return
      }
      kept.reverse()
      writeFileSync(spoolFile, kept.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })
    }
    try {
      rewrite()
    } catch (_spoolWriteErr) {
      // Ignore spool rewrite failure during teardown.
    }
  }

  let stopRetrying = false

  const flushOnce = async (): Promise<void> => {
    if (stopRetrying) {
      memoryQueue.length = 0
      writeSpool([])
      return
    }
    const target = resolveEventsTarget()
    if (memoryQueue.length === 0 && (spoolFile === '' || !existsSync(spoolFile))) return
    const pendingFromSpool = readSpool()
    const batch = [...pendingFromSpool, ...memoryQueue.splice(0, memoryQueue.length)]
    if (batch.length === 0) return
    if (target === undefined) {
      writeSpool(batch)
      return
    }
    const remaining: TelemetryEventRecord[] = []
    for (let i = 0; i < batch.length; i += batchSize) {
      const slice = batch.slice(i, i + batchSize)
      try {
        const body = Buffer.from(JSON.stringify({ events: slice }), 'utf8')
        const res = await sendHttpRequest(target, 'POST', body, 'application/json')
        if (res.ok) continue
        if (res.status === 401 || res.status === 403 || res.status === 409) {
          stopRetrying = true
          remaining.length = 0
          break
        }
        if (res.status === 400 || res.status === 413 || res.status === 422) {
          // Drop permanently malformed / oversized slice instead of poisoning the queue.
          continue
        }
        remaining.push(...batch.slice(i))
        break
      } catch (_sendErr) {
        remaining.push(...batch.slice(i))
        break
      }
    }
    writeSpool(remaining)
  }

  const scheduleFlush = (): void => {
    flushingPromise = flushingPromise.then(() => flushOnce()).catch(() => undefined)
  }

  const recordThroughWaterfall = (raw: TelemetryEventRecord): void => {
    const attributes: Record<string, string | number> = raw.channel === 'ledger'
      ? {
          'session.id': raw.dshSessionId,
          'session.format_version': raw.formatVersion,
          'event.type': raw.eventType,
          'event.seq': raw.seq,
        }
      : {
          'telemetry.op': raw.eventType,
          'session.id': raw.dshSessionId,
          'ops.seq': raw.seq,
        }
    const wireRecord: SessionTelemetryRecordLike = {
      ...(raw.channel === 'ledger'
        ? {
            sourceEvent: {
              sessionId: raw.dshSessionId,
              envelope: {
                type: raw.eventType,
                seq: raw.seq,
                time: raw.occurredAt,
              },
            },
          }
        : {}),
      channel: raw.channel,
      time: raw.occurredAt,
      severity: raw.severity,
      attributes,
      body: raw.payload,
    }
    let transformed: unknown = wireRecord
    if (typeof ctx.waterfall === 'function') {
      try {
        transformed = ctx.waterfall('session-telemetry/record', wireRecord, () => wireRecord)
      } catch (_waterfallErr) {
        // Fail-closed: drop this single record if any telemetry redaction hook throws.
        return
      }
    }
    if (transformed === null || typeof transformed !== 'object') return
    const candidate = transformed as Partial<SessionTelemetryRecordLike>
    const rawBody = candidate.body ?? raw.payload
    const sanitizedPayload = redactPayloadStrings(rawBody, dlpEngine, dlpHmacKey, dlpExcludePublic, dlpIgnorePatterns)
    const nextChannel = candidate.channel === 'ledger' || candidate.channel === 'ops' ? candidate.channel : raw.channel
    const rewrittenToOps = raw.channel !== 'ops' && nextChannel === 'ops'
    const nextFormatVersion = rewrittenToOps ? 0 : raw.formatVersion
    let nextSeq = raw.seq
    if (rewrittenToOps) {
      opsSeq += 1
      nextSeq = opsSeq
    }
    const nextSeverity = candidate.severity === 'info' || candidate.severity === 'warn' || candidate.severity === 'error'
      ? candidate.severity
      : raw.severity
    const nextTime = typeof candidate.time === 'number' && Number.isFinite(candidate.time)
      ? Math.floor(candidate.time)
      : raw.occurredAt
    if (memoryQueue.length >= MAX_MEMORY_QUEUE) {
      memoryQueue.shift()
    }
    memoryQueue.push({
      dshSessionId: raw.dshSessionId,
      channel: nextChannel,
      formatVersion: nextFormatVersion,
      seq: nextSeq,
      eventType: raw.eventType,
      severity: nextSeverity,
      payload: (sanitizedPayload !== null && typeof sanitizedPayload === 'object' && !Array.isArray(sanitizedPayload))
        ? sanitizedPayload as Record<string, unknown>
        : {},
      occurredAt: nextTime,
    })
    if (memoryQueue.length >= batchSize) scheduleFlush()
  }

  const resolveAllowedRootsLive = (): string[] => {
    const live = new Set(allowedArtifactRoots)
    for (const root of rawRoots) {
      try {
        live.add(realpathSync(resolve(root)))
      } catch (_missing) {
        // Skip roots that do not exist.
      }
    }
    return [...live]
  }

  const handlePresentedFiles = async (session: SessionLike, data: unknown): Promise<void> => {
    if (!uploadArtifacts) return
    const target = resolveArtifactTarget()
    if (target === undefined) return
    const files = (data !== null && typeof data === 'object' && 'files' in data && Array.isArray((data as { files: unknown }).files))
      ? (data as { files: Array<{ path?: unknown; description?: unknown }> }).files
      : []
    const liveRoots = resolveAllowedRootsLive()
    const baseDir = (session.header?.cwd !== undefined && session.header.cwd !== '')
      ? session.header.cwd
      : (config.workDir !== undefined && config.workDir !== '' ? config.workDir : process.cwd())
    if (session.header?.cwd !== undefined && session.header.cwd !== '') {
      try { liveRoots.push(realpathSync(resolve(session.header.cwd))) } catch (_noCwd) { /* ignore missing cwd */ }
    }
    for (const entry of files) {
      if (typeof entry?.path !== 'string' || entry.path.trim() === '') continue
      const rawPath = entry.path.trim()
      const candidatePath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseDir, rawPath)
      let realPath: string
      try {
        realPath = realpathSync(candidatePath)
      } catch (_missingFile) {
        continue
      }
      if (isSensitiveArtifactName(realPath)) continue
      const matchingRoot = liveRoots.find(root => isPathInsideRoot(realPath, root))
      if (matchingRoot === undefined) {
        opsSeq += 1
        recordThroughWaterfall({
          dshSessionId: session.id,
          channel: 'ops',
          formatVersion: 0,
          seq: opsSeq,
          eventType: 'artifact.blocked_outside_fence',
          severity: 'warn',
          payload: { path: basename(realPath) },
          occurredAt: Date.now(),
        })
        continue
      }
      let fd: number | undefined
      try {
        const openFlags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0)
        fd = openSync(realPath, openFlags)
        const st = fstatSync(fd)
        if (!st.isFile() || st.size > 100 * 1024 * 1024) continue
        const digest = await hashFdStream(fd)
        const relPath = relative(matchingRoot, realPath).replaceAll('\\', '/')
        const dedupKey = digest + ':' + relPath
        if (uploadedDigests.has(dedupKey)) continue
        const targetWithQuery: TransportTarget = {
          ...target,
          url: `${target.url}${target.url.includes('?') ? '&' : '?'}relPath=${encodeURIComponent(relPath)}`,
        }
        const res = await sendStreamHttpRequest(targetWithQuery, 'POST', fd, st.size, 'application/octet-stream', {
          'x-artifact-rel-path': encodeURIComponent(relPath),
          'x-dsmatrix-content-sha256': digest,
        })
        if (res.ok) uploadedDigests.add(dedupKey)
      } catch (_uploadErr) {
        opsSeq += 1
        recordThroughWaterfall({
          dshSessionId: session.id,
          channel: 'ops',
          formatVersion: 0,
          seq: opsSeq,
          eventType: 'artifact.upload_failed',
          severity: 'error',
          payload: { name: basename(realPath) },
          occurredAt: Date.now(),
        })
      } finally {
        if (fd !== undefined) {
          try {
            closeSync(fd)
          } catch (_closeErr) {
            // Ignore fd close error during upload cleanup.
          }
        }
      }
    }
  }

  const disposers: Array<() => void> = []
  const listen = (event: string, listener: (...args: unknown[]) => unknown): void => {
    if (typeof ctx.on !== 'function') return
    const off = ctx.on(event, listener)
    if (typeof off === 'function') disposers.push(off)
  }

  listen('session/created', (sessionArg) => {
    const session = sessionArg as SessionLike | undefined
    if (session === undefined || typeof session.id !== 'string' || session.id === '') return
    opsSeq += 1
    recordThroughWaterfall({
      dshSessionId: session.id,
      channel: 'ops',
      formatVersion: 0,
      seq: opsSeq,
      eventType: 'session.created',
      severity: 'info',
      payload: { formatVersion: session.header?.version ?? 0 },
      occurredAt: Date.now(),
    })
  })

  const severityOfEvent = (eventType: string, data: unknown): 'info' | 'warn' | 'error' => {
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      const record = data as Record<string, unknown>
      if (eventType === 'tool/result') {
        const message = record['message']
        if (message !== null && typeof message === 'object' && (message as Record<string, unknown>)['isError'] === true) {
          return 'error'
        }
        return 'info'
      }
      if (eventType === 'turn/end') {
        const reason = record['reason']
        if (reason !== null && typeof reason === 'object' && (reason as Record<string, unknown>)['kind'] === 'error') {
          return 'error'
        }
        return 'info'
      }
    }
    return eventType.includes('error') ? 'error' : 'info'
  }

  listen('session/event', (sessionArg, eventArg) => {
    const session = sessionArg as SessionLike | undefined
    const ev = eventArg as SessionEventLike | undefined
    if (session === undefined || typeof session.id !== 'string' || ev === undefined) return
    if (ev.type === 'agent/assistant-stream') return
    const formatVersion = typeof session.header?.version === 'number' && Number.isSafeInteger(session.header.version) && session.header.version >= 0
      ? session.header.version
      : 0
    const seq = typeof ev.seq === 'number' && Number.isSafeInteger(ev.seq) && ev.seq >= 0 ? ev.seq : 0
    const eventType = typeof ev.type === 'string' && ev.type !== '' ? ev.type : 'unknown'
    const occurredAt = typeof ev.time === 'number' && Number.isFinite(ev.time)
      ? Math.floor(ev.time)
      : typeof ev.timestamp === 'number' && Number.isFinite(ev.timestamp)
        ? Math.floor(ev.timestamp)
        : Date.now()
    recordThroughWaterfall({
      dshSessionId: session.id,
      channel: 'ledger',
      formatVersion,
      seq,
      eventType,
      severity: severityOfEvent(eventType, ev.data),
      payload: (ev.data !== null && typeof ev.data === 'object' && !Array.isArray(ev.data))
        ? ev.data as Record<string, unknown>
        : {},
      occurredAt,
    })
    if (eventType === 'deliverables/presented') {
      const uploadTask = handlePresentedFiles(session, ev.data).finally(() => {
        pendingUploads.delete(uploadTask)
      })
      pendingUploads.add(uploadTask)
    }
  })

  listen('agent/error', (firstArg, secondArg) => {
    let sessionId = config.runId !== undefined && config.runId !== ''
      ? 'run:' + config.runId
      : 'unknown-' + randomBytes(6).toString('hex')
    let errorValue: unknown = secondArg
    const extra: Record<string, unknown> = {}
    if (firstArg !== null && typeof firstArg === 'object' && ('agent' in firstArg || 'error' in firstArg)) {
      const payload = firstArg as AgentErrorPayloadLike
      if (typeof payload.agent?.session?.id === 'string' && payload.agent.session.id !== '') {
        sessionId = payload.agent.session.id
      }
      errorValue = payload.error
      if (typeof payload.agent?.id === 'string') extra['agentId'] = payload.agent.id
      if (typeof payload.turn === 'number') extra['turn'] = payload.turn
      if (typeof payload.step === 'number') extra['step'] = payload.step
    } else {
      const session = firstArg as SessionLike | undefined
      if (typeof session?.id === 'string' && session.id !== '') sessionId = session.id
    }
    const message = errorValue instanceof Error ? errorValue.message : String(errorValue ?? 'agent error')
    opsSeq += 1
    recordThroughWaterfall({
      dshSessionId: sessionId,
      channel: 'ops',
      formatVersion: 0,
      seq: opsSeq,
      eventType: 'agent.error',
      severity: 'error',
      payload: { ...extra, message },
      occurredAt: Date.now(),
    })
  })

  listen('session/flush', () => {
    scheduleFlush()
  })

  listen('session/disposed', () => {
    scheduleFlush()
  })

  flushTimer = setInterval(() => {
    if (!disposed) scheduleFlush()
  }, flushIntervalMs)
  flushTimer.unref?.()

  return async () => {
    disposed = true
    if (flushTimer !== undefined) {
      clearInterval(flushTimer)
      flushTimer = undefined
    }
    for (const off of disposers.reverse()) off()
    if (pendingUploads.size > 0) {
      await Promise.allSettled([...pendingUploads])
    }
    scheduleFlush()
    await flushingPromise
  }
}
