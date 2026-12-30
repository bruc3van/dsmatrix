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
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { buildEffectiveDlpRules, compileDlpEngine } from '@dsmatrix/security-policy/dlp'
import { inferArtifactMimeType, isPathInsideRoot, isSensitiveArtifactName } from './artifact-upload.ts'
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
const NON_SECRET_TOKEN_KEY_RE = /^(?:input|output|prompt|completion|total|max|cache_?read|cache_?write|reasoning)_?tokens?$|^token_?count$/i
const SENSITIVE_FIELD_KEY_RE = /^(?:token|key|secret|password|passwd|pwd|authorization|cookie|bearer)$|(?:^|[_-])(?:api[_-]?key|access[_-]?key|secret|password|passwd|pwd|private[_-]?key|auth(?:orization)?|cookie|bearer|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|csrf[_-]?token|x-api-key)(?:$|[_-])/i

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

const MAX_ERROR_BODY_BYTES = 4 * 1024
const MAX_BATCH_BODY_BYTES = 1_500_000
const MAX_SINGLE_EVENT_PAYLOAD_BYTES = 64 * 1024

function parseTelemetryErrorCode(raw: string): string | undefined {
  try {
    const decoded: unknown = JSON.parse(raw)
    if (decoded !== null && typeof decoded === 'object' && !Array.isArray(decoded)) {
      const errField = (decoded as { error?: unknown }).error
      if (typeof errField === 'string' && errField.trim() !== '') {
        return errField.trim()
      }
    }
    return undefined
  } catch (_parseErr) {
    return undefined
  }
}

function sendHttpRequest(
  target: TransportTarget,
  method: string,
  body: Buffer,
  contentType: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ ok: boolean; status: number; errorCode?: string }> {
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
      const status = res.statusCode ?? 0
      const ok = status >= 200 && status < 300
      if (ok) {
        res.resume()
        res.once('end', () => resolveReq({ ok: true, status }))
        return
      }
      const chunks: Buffer[] = []
      let collected = 0
      res.on('data', (chunk: Buffer | string) => {
        if (collected >= MAX_ERROR_BODY_BYTES) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
        const take = Math.min(buf.byteLength, MAX_ERROR_BODY_BYTES - collected)
        chunks.push(take === buf.byteLength ? buf : buf.subarray(0, take))
        collected += take
      })
      res.once('end', () => {
        const errorCode = collected > 0
          ? parseTelemetryErrorCode(Buffer.concat(chunks).toString('utf8'))
          : undefined
        resolveReq({ ok: false, status, ...(errorCode !== undefined ? { errorCode } : {}) })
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

  const parseSpoolRecord = (line: string): TelemetryEventRecord | undefined => {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (_badLine) {
      // Skip malformed JSONL line from interrupted spool write.
      return undefined
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const rec = parsed as Record<string, unknown>
    const channel = rec['channel'] === 'ops' ? 'ops' : rec['channel'] === 'ledger' ? 'ledger' : undefined
    const dshSessionId = typeof rec['dshSessionId'] === 'string' ? rec['dshSessionId'] : undefined
    const eventType = typeof rec['eventType'] === 'string' && rec['eventType'] !== '' ? rec['eventType'] : undefined
    const seq = typeof rec['seq'] === 'number' && Number.isSafeInteger(rec['seq']) ? rec['seq'] : undefined
    const formatVersion = typeof rec['formatVersion'] === 'number' && Number.isSafeInteger(rec['formatVersion']) ? rec['formatVersion'] : 0
    const occurredAt = typeof rec['occurredAt'] === 'number' && Number.isFinite(rec['occurredAt']) ? rec['occurredAt'] : Date.now()
    if (channel === undefined || dshSessionId === undefined || eventType === undefined || seq === undefined) return undefined
    const rawSeverity = rec['severity']
    const severity: TelemetryEventRecord['severity'] = rawSeverity === 'warn' || rawSeverity === 'error' ? rawSeverity : 'info'
    const payload = rec['payload'] !== null && typeof rec['payload'] === 'object' && !Array.isArray(rec['payload'])
      ? rec['payload'] as Record<string, unknown>
      : {}
    return {
      dshSessionId,
      channel,
      formatVersion,
      seq,
      eventType,
      severity,
      payload,
      occurredAt,
    }
  }

  const readSpool = (): TelemetryEventRecord[] => {
    if (spoolFile === '' || !existsSync(spoolFile)) return []
    try {
      const lines = readFileSync(spoolFile, 'utf8').split('\n').filter(line => line.trim() !== '')
      const out: TelemetryEventRecord[] = []
      for (const line of lines) {
        const record = parseSpoolRecord(line)
        if (record !== undefined) out.push(record)
      }
      return out
    } catch (_readSpoolErr) {
      // Unreadable telemetry spool falls back to empty queue.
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
  const droppedStats = new Map<string, number>()

  const partitionIntoByteBoundedBatches = (items: readonly TelemetryEventRecord[]): TelemetryEventRecord[][] => {
    const out: TelemetryEventRecord[][] = []
    let current: TelemetryEventRecord[] = []
    let currentBytes = 14 // `{"events":[]}` overhead
    const flushCurrent = (): void => {
      if (current.length > 0) {
        out.push(current)
        current = []
        currentBytes = 14
      }
    }
    for (const ev of items) {
      const serializedEv = JSON.stringify(ev) ?? '{}'
      const evBytes = Buffer.byteLength(serializedEv, 'utf8') + 1
      const serializedPayload = JSON.stringify(ev.payload ?? {}) ?? '{}'
      const payloadBytes = Buffer.byteLength(serializedPayload, 'utf8')
      if (payloadBytes > MAX_SINGLE_EVENT_PAYLOAD_BYTES || evBytes + 14 > MAX_BATCH_BODY_BYTES) {
        flushCurrent()
        out.push([ev])
        continue
      }
      if (current.length >= batchSize || (current.length > 0 && currentBytes + evBytes > MAX_BATCH_BODY_BYTES)) {
        flushCurrent()
      }
      current.push(ev)
      currentBytes += evBytes
    }
    flushCurrent()
    return out
  }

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

    const workStack: TelemetryEventRecord[][] = partitionIntoByteBoundedBatches(batch).reverse()
    const remaining: TelemetryEventRecord[] = []
    const droppedInFlush: Array<{ reason: string; eventType: string; channel: 'ledger' | 'ops'; seq: number; dshSessionId: string }> = []

    while (workStack.length > 0) {
      const slice = workStack.pop()
      if (slice === undefined || slice.length === 0) continue
      try {
        const body = Buffer.from(JSON.stringify({ events: slice }), 'utf8')
        const res = await sendHttpRequest(target, 'POST', body, 'application/json')
        if (res.ok) continue
        if (res.status === 401 || res.status === 403 || res.status === 409) {
          stopRetrying = true
          remaining.length = 0
          workStack.length = 0
          break
        }
        if (res.status === 400 && res.errorCode === 'event_limit_exceeded') {
          droppedStats.set('event_limit_exceeded', (droppedStats.get('event_limit_exceeded') ?? 0) + slice.length)
          stopRetrying = true
          remaining.length = 0
          workStack.length = 0
          break
        }
        if (res.status === 400 || res.status === 413 || res.status === 422) {
          if (slice.length > 1) {
            const mid = Math.ceil(slice.length / 2)
            const left = slice.slice(0, mid)
            const right = slice.slice(mid)
            if (right.length > 0) workStack.push(right)
            if (left.length > 0) workStack.push(left)
            continue
          }
          const bad = slice[0]
          if (bad !== undefined) {
            const reason = res.errorCode ?? `http_${String(res.status)}`
            const statKey = `${reason}:${bad.channel}:${bad.eventType}`
            droppedStats.set(statKey, (droppedStats.get(statKey) ?? 0) + 1)
            if (bad.eventType !== 'telemetry.event_dropped') {
              droppedInFlush.push({
                reason,
                eventType: bad.eventType,
                channel: bad.channel,
                seq: bad.seq,
                dshSessionId: bad.dshSessionId,
              })
            }
            console.warn(
              `[dsmatrix-telemetry] isolated undeliverable event (${reason}, channel=${bad.channel}, type=${bad.eventType}, seq=${String(bad.seq)})`,
            )
          }
          continue
        }
        remaining.push(...slice)
        while (workStack.length > 0) {
          const rest = workStack.pop()
          if (rest !== undefined) remaining.push(...rest)
        }
        break
      } catch (_sendErr) {
        remaining.push(...slice)
        while (workStack.length > 0) {
          const rest = workStack.pop()
          if (rest !== undefined) remaining.push(...rest)
        }
        break
      }
    }

    if (!stopRetrying && droppedInFlush.length > 0) {
      const firstDropped = droppedInFlush[0]
      if (firstDropped !== undefined) {
        opsSeq += 1
        const summaryEvent: TelemetryEventRecord = {
          dshSessionId: firstDropped.dshSessionId || 'telemetry',
          channel: 'ops',
          formatVersion: 0,
          seq: opsSeq,
          eventType: 'telemetry.event_dropped',
          severity: 'warn',
          payload: {
            droppedCount: droppedInFlush.length,
            reasons: [...new Set(droppedInFlush.map(d => d.reason))].slice(0, 10),
            samples: droppedInFlush.slice(0, 5).map(d => ({
              reason: d.reason,
              channel: d.channel,
              eventType: d.eventType,
              seq: d.seq,
            })),
          },
          occurredAt: Date.now(),
        }
        try {
          const diagRes = await sendHttpRequest(target, 'POST', Buffer.from(JSON.stringify({ events: [summaryEvent] }), 'utf8'), 'application/json')
          if (!diagRes.ok && diagRes.status >= 500) {
            remaining.push(summaryEvent)
          }
        } catch (diagErr) {
          console.warn('[dsmatrix-telemetry] failed to post dropped-event summary:', diagErr instanceof Error ? diagErr.message : String(diagErr))
        }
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
    if ((config.allowedArtifactRoots === undefined || config.allowedArtifactRoots.length === 0) && session.header?.cwd !== undefined && session.header.cwd !== '') {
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
        if (typeof constants.O_NOFOLLOW !== 'number') {
          const lst = lstatSync(realPath)
          if (!lst.isFile() || lst.isSymbolicLink()) continue
          const verifiedReal = realpathSync(realPath)
          if (isSensitiveArtifactName(verifiedReal) || !liveRoots.some((root) => isPathInsideRoot(verifiedReal, root))) {
            continue
          }
        }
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
        const res = await sendStreamHttpRequest(targetWithQuery, 'POST', fd, st.size, inferArtifactMimeType(realPath), {
          'x-artifact-rel-path': encodeURIComponent(relPath),
          'x-dsmatrix-content-sha256': digest,
        })
        if (res.ok) {
          uploadedDigests.add(dedupKey)
          if (uploadedDigests.size > 1_000) {
            const oldest = uploadedDigests.values().next().value
            if (typeof oldest === 'string') uploadedDigests.delete(oldest)
          }
        }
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
