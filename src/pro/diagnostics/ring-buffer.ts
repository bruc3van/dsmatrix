import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'
import type {
  DiagnosticsEvent,
  DiagnosticsEventCategory,
  DiagnosticsEventLevel,
  DiagnosticsHostExitInfo,
  DiagnosticsMetaValue,
  DiagnosticsSlowOperation,
  DiagnosticsSyncRecord,
} from './types.ts'

export interface DiagnosticsRecorderOptions {
  readonly maxEvents?: number
  readonly maxSyncRecords?: number
  readonly maxSlowOps?: number
  readonly slowOpThresholdMs?: number
  readonly logFilePath?: string
  readonly maxLogFileBytes?: number
  readonly flushIntervalMs?: number
  readonly enableEventLoopMonitor?: boolean
  readonly sanitizeLine?: (line: string) => string
}

export interface DiagnosticsRecordEventInput {
  readonly category: DiagnosticsEventCategory
  readonly level: DiagnosticsEventLevel
  readonly code: string
  readonly message: string
  readonly durationMs?: number
  readonly httpStatus?: number
  readonly requestId?: string
  readonly meta?: Record<string, DiagnosticsMetaValue>
}

export interface DiagnosticsEventLoopDelay {
  readonly p50: number
  readonly p95: number
  readonly max: number
}

export interface DiagnosticsLogHealth {
  readonly droppedLines: number
  readonly pendingLines: number
  readonly lastWriteError?: string
}

interface LogWriteChunk {
  readonly lines: string[]
  readonly payload: string
  readonly bytes: number
  readonly rotateBefore: boolean
}

function buildLogWriteChunks(lines: readonly string[], initialBytes: number, maxBytes: number): LogWriteChunk[] {
  const chunks: LogWriteChunk[] = []
  let activeBytes = initialBytes
  let chunkLines: string[] = []
  let chunkBytes = 0
  let rotateNext = false

  const emitChunk = (): void => {
    if (chunkLines.length === 0) return
    chunks.push({
      lines: chunkLines,
      payload: chunkLines.join(''),
      bytes: chunkBytes,
      rotateBefore: rotateNext,
    })
    chunkLines = []
    chunkBytes = 0
    activeBytes = 0
    rotateNext = true
  }

  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, 'utf8')
    if (activeBytes + chunkBytes + lineBytes > maxBytes) {
      if (chunkLines.length > 0) {
        emitChunk()
      } else if (activeBytes > 0) {
        rotateNext = true
        activeBytes = 0
      }
    }
    chunkLines.push(line)
    chunkBytes += lineBytes
  }
  emitChunk()
  return chunks
}

const DEFAULT_MAX_EVENTS = 250
const DEFAULT_MAX_SYNC_RECORDS = 25
const DEFAULT_MAX_SLOW_OPS = 20
const DEFAULT_SLOW_OP_THRESHOLD_MS = 500
const DEFAULT_MAX_LOG_FILE_BYTES = 256 * 1024
const DEFAULT_FLUSH_INTERVAL_MS = 250
const MAX_PENDING_LOG_LINES = 500

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns < 0) return 0
  return Math.round((ns / 1e6) * 100) / 100
}

const SENSITIVE_META_KEY_RE = /(?:authorization|set-cookie|cookie|api[_-]?key|private[_-]?key|hmac[_-]?key|token|secret|password|passwd)/iu

function safeLogSanitize(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, '<REDACTED_PRIVATE_KEY>')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/gu, '<REDACTED_PRIVATE_KEY>')
    .replace(/(?:[A-Za-z0-9+/=\r\n]{16,})?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, '<REDACTED_PRIVATE_KEY>')
    .replace(/\b(?:sk|kb)-dsmatrix-[A-Za-z0-9._-]{4,}/gu, '<REDACTED_SECRET>')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/gu, '<REDACTED_SECRET>')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, '<REDACTED_SECRET>')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/giu, '$1 <REDACTED_SECRET>')
    .replace(/(["']?\b(?:Authorization|(?:Set-)?Cookie|X-DSMatrix-(?:Device-Proof|Runner-Lease))\b["']?\s*:\s*)(?!<REDACTED_SECRET>|\[redacted\])(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\r\n"}]+)/giu, '$1<REDACTED_SECRET>')
    .replace(/\b(dsh-(?:desktop-session|auth-[a-z0-9_-]*)=)[^&#\s"'<>)\]},;]+/giu, '$1<REDACTED>')
    .replace(/([?&#](?:token|access_token|refresh_token|key|api_key|apikey|secret|sig|signature|auth|code|session|jwt|password)=)[^&#\s"'<>)\]},;]+/giu, '$1<REDACTED>')
    .replace(/\b([A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|client[_-]?secret|private[_-]?key|hmac[_-]?key|password|passwd|secret|id[_-]?token|token))(\s*[:=]\s*)[^\s&,;"'}\]]+/giu, '$1$2<REDACTED_SECRET>')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)(?!<REDACTED_AUTH>@)[^/\s@?#]+@/giu, '$1<REDACTED_AUTH>@')
    .slice(0, 1_500)
}

export class DiagnosticsRecorder {
  readonly startedAtMs: number
  readonly startedAtIso: string
  private readonly maxEvents: number
  private readonly maxSyncRecords: number
  private readonly maxSlowOps: number
  private readonly slowOpThresholdMs: number
  private readonly logFilePath: string | undefined
  private readonly prevLogFilePath: string | undefined
  private readonly maxLogFileBytes: number
  private readonly flushIntervalMs: number
  private readonly sanitizeLine: (line: string) => string
  private readonly events: DiagnosticsEvent[] = []
  private readonly syncRecords: DiagnosticsSyncRecord[] = []
  private readonly slowOps: DiagnosticsSlowOperation[] = []
  private readonly milestones: Record<string, number> = {}
  private readonly pendingLogLines: string[] = []
  private flushTimer: ReturnType<typeof setTimeout> | undefined
  private flushChain: Promise<void> = Promise.resolve()
  private asyncFlushActive = false
  private syncGeneration = 0
  private logDirReady = false
  private currentLogBytes: number | undefined
  private droppedLogLines = 0
  private lastLogWriteError: string | undefined
  private eventSeq = 0
  private hostSpawnCount = 0
  private hostStartedAtMs: number | undefined
  private lastHostExit: DiagnosticsHostExitInfo | undefined
  private lastRequestId: { value: string; at: number } | undefined
  private eventLoopMonitor: IntervalHistogram | undefined
  private disposed = false

  constructor(options: DiagnosticsRecorderOptions = {}) {
    this.startedAtMs = Date.now()
    this.startedAtIso = new Date(this.startedAtMs).toISOString()
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS
    this.maxSyncRecords = options.maxSyncRecords ?? DEFAULT_MAX_SYNC_RECORDS
    this.maxSlowOps = options.maxSlowOps ?? DEFAULT_MAX_SLOW_OPS
    this.slowOpThresholdMs = options.slowOpThresholdMs ?? DEFAULT_SLOW_OP_THRESHOLD_MS
    this.logFilePath = options.logFilePath
    this.prevLogFilePath = options.logFilePath !== undefined
      ? (options.logFilePath.endsWith('.jsonl')
          ? options.logFilePath.replace(/\.jsonl$/u, '.prev.jsonl')
          : `${options.logFilePath}.prev`)
      : undefined
    this.maxLogFileBytes = options.maxLogFileBytes ?? DEFAULT_MAX_LOG_FILE_BYTES
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS
    this.sanitizeLine = options.sanitizeLine ?? safeLogSanitize

    if (options.enableEventLoopMonitor !== false) {
      try {
        const monitor = monitorEventLoopDelay({ resolution: 20 })
        monitor.enable()
        this.eventLoopMonitor = monitor
      } catch {
        this.eventLoopMonitor = undefined
      }
    }
  }

  markMilestone(name: string, elapsedMs?: number): void {
    if (this.disposed) return
    const ms = elapsedMs !== undefined ? Math.max(0, Math.round(elapsedMs)) : Math.max(0, Date.now() - this.startedAtMs)
    this.milestones[name] = ms
  }

  noteHostSpawn(): void {
    if (this.disposed) return
    this.hostSpawnCount += 1
    this.hostStartedAtMs = Date.now()
    this.record({
      category: 'lifecycle',
      level: 'info',
      code: 'host_spawn',
      message: `host spawn #${String(this.hostSpawnCount)}`,
    })
  }

  noteHostExit(info: Omit<DiagnosticsHostExitInfo, 'at'>): void {
    if (this.disposed) return
    this.hostStartedAtMs = undefined
    this.lastHostExit = { at: new Date().toISOString(), ...info }
    this.record({
      category: 'lifecycle',
      level: info.code === 0 ? 'info' : 'error',
      code: 'host_exit',
      message: `host exited code=${String(info.code ?? 'null')} signal=${String(info.signal ?? 'null')}`,
    })
  }

  noteRequestId(requestId: string | undefined): void {
    if (this.disposed || typeof requestId !== 'string') return
    const trimmed = requestId.trim()
    if (trimmed === '') return
    this.lastRequestId = { value: trimmed.slice(0, 128), at: Date.now() }
  }

  getRecentRequestId(maxAgeMs = 30_000): string | undefined {
    if (this.lastRequestId === undefined) return undefined
    if (Date.now() - this.lastRequestId.at > maxAgeMs) return undefined
    return this.lastRequestId.value
  }

  getLastRequestId(): string | undefined {
    return this.lastRequestId?.value
  }

  getHostSpawnCount(): number {
    return this.hostSpawnCount
  }

  getHostUptimeSeconds(): number | undefined {
    if (this.hostStartedAtMs === undefined) return undefined
    return Math.max(0, Math.round((Date.now() - this.hostStartedAtMs) / 1_000))
  }

  getLastHostExit(): DiagnosticsHostExitInfo | undefined {
    return this.lastHostExit
  }

  private sanitizeMeta(meta: Record<string, DiagnosticsMetaValue>): Record<string, DiagnosticsMetaValue> {
    const out: Record<string, DiagnosticsMetaValue> = {}
    for (const [key, value] of Object.entries(meta)) {
      if (SENSITIVE_META_KEY_RE.test(key)) {
        out[key] = '<REDACTED_SECRET>'
      } else if (typeof value === 'string') {
        out[key] = this.sanitizeLine(value)
      } else {
        out[key] = value
      }
    }
    return out
  }

  record(input: DiagnosticsRecordEventInput): void {
    if (this.disposed) return
    this.eventSeq += 1
    const event: DiagnosticsEvent = {
      at: new Date().toISOString(),
      seq: this.eventSeq,
      category: input.category,
      level: input.level,
      code: input.code.slice(0, 80),
      message: this.sanitizeLine(input.message),
      ...(input.durationMs !== undefined ? { durationMs: Math.round(input.durationMs) } : {}),
      ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
      ...(input.requestId !== undefined && input.requestId !== '' ? { requestId: input.requestId.slice(0, 128) } : {}),
      ...(input.meta !== undefined ? { meta: this.sanitizeMeta(input.meta) } : {}),
    }
    this.events.push(event)
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents)
    }
    if (input.requestId !== undefined && input.requestId !== '') {
      this.noteRequestId(input.requestId)
    }
    if (input.durationMs !== undefined && input.durationMs >= this.slowOpThresholdMs) {
      this.recordSlowOperation(`${input.category}:${input.code}`, input.durationMs)
    }
    this.appendLogLine(event)
  }

  recordSync(record: DiagnosticsSyncRecord): void {
    if (this.disposed) return
    const enriched: DiagnosticsSyncRecord = {
      ...record,
      requestId: record.requestId ?? this.getRecentRequestId(15_000),
    }
    this.syncRecords.push(enriched)
    if (this.syncRecords.length > this.maxSyncRecords) {
      this.syncRecords.splice(0, this.syncRecords.length - this.maxSyncRecords)
    }
    this.record({
      category: 'sync',
      level: record.outcome === 'failed' ? 'error' : record.outcome === 'partial' ? 'warn' : 'info',
      code: `sync_${record.outcome}`,
      message: `trigger=${record.trigger} outcome=${record.outcome} rev=${String(record.revision ?? '-')} problems=${String(record.problemCount ?? 0)}`,
      durationMs: record.durationMs,
      ...(record.httpStatus !== undefined ? { httpStatus: record.httpStatus } : {}),
      ...(enriched.requestId !== undefined ? { requestId: enriched.requestId } : {}),
    })
  }

  recordSlowOperation(name: string, durationMs: number): void {
    if (this.disposed || durationMs < this.slowOpThresholdMs) return
    this.slowOps.push({
      at: new Date().toISOString(),
      name: name.slice(0, 80),
      durationMs: Math.round(durationMs),
    })
    this.slowOps.sort((a, b) => b.durationMs - a.durationMs)
    if (this.slowOps.length > this.maxSlowOps) {
      this.slowOps.length = this.maxSlowOps
    }
  }

  getEvents(): DiagnosticsEvent[] {
    return [...this.events]
  }

  getSyncRecords(): DiagnosticsSyncRecord[] {
    return [...this.syncRecords]
  }

  getSlowOperations(): DiagnosticsSlowOperation[] {
    return [...this.slowOps]
  }

  getMilestones(): Record<string, number> {
    return { ...this.milestones }
  }

  getEventLoopDelayMs(): DiagnosticsEventLoopDelay | undefined {
    const monitor = this.eventLoopMonitor
    if (monitor === undefined) return undefined
    try {
      return {
        p50: nsToMs(monitor.percentile(50)),
        p95: nsToMs(monitor.percentile(95)),
        max: nsToMs(monitor.max),
      }
    } catch {
      return undefined
    }
  }

  getLogHealth(): DiagnosticsLogHealth {
    return {
      droppedLines: this.droppedLogLines,
      pendingLines: this.pendingLogLines.length,
      ...(this.lastLogWriteError !== undefined ? { lastWriteError: this.lastLogWriteError } : {}),
    }
  }

  getLogFilePaths(): string[] {
    const paths: string[] = []
    if (this.prevLogFilePath !== undefined && existsSync(this.prevLogFilePath)) {
      paths.push(this.prevLogFilePath)
    }
    if (this.logFilePath !== undefined && existsSync(this.logFilePath)) {
      paths.push(this.logFilePath)
    }
    return paths
  }

  async flush(): Promise<void> {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    this.scheduleFlushImmediate()
    await this.flushChain
  }

  flushSync(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    const filePath = this.logFilePath
    if (filePath === undefined || this.pendingLogLines.length === 0) return
    const batch = this.pendingLogLines.splice(0, this.pendingLogLines.length)
    const concurrentAsync = this.asyncFlushActive
    this.syncGeneration += 1
    let chunkIndex = 0
    let chunks: LogWriteChunk[] = []
    try {
      if (!this.logDirReady) {
        mkdirSync(dirname(filePath), { recursive: true })
        this.logDirReady = true
      }
      let activeBytes = concurrentAsync ? undefined : this.currentLogBytes
      if (activeBytes === undefined) {
        try {
          activeBytes = statSync(filePath).size
        } catch {
          activeBytes = 0
        }
      }
      chunks = buildLogWriteChunks(batch, activeBytes, this.maxLogFileBytes)
      for (; chunkIndex < chunks.length; chunkIndex += 1) {
        const chunk = chunks[chunkIndex]
        if (chunk === undefined) continue
        if (chunk.rotateBefore && this.prevLogFilePath !== undefined) {
          rmSync(this.prevLogFilePath, { force: true })
          if (existsSync(filePath)) renameSync(filePath, this.prevLogFilePath)
          activeBytes = 0
        }
        appendFileSync(filePath, chunk.payload, { encoding: 'utf8', mode: 0o600 })
        activeBytes += chunk.bytes
      }
      this.currentLogBytes = concurrentAsync ? undefined : activeBytes
      this.lastLogWriteError = undefined
    } catch (error) {
      this.logDirReady = false
      this.currentLogBytes = undefined
      this.lastLogWriteError = error instanceof Error ? (error.message || error.name) : String(error)
      const remaining = chunks.length > 0
        ? chunks.slice(chunkIndex).flatMap(c => c.lines)
        : batch
      this.requeueFront(remaining)
    }
  }

  private disableEventLoopMonitor(): void {
    if (this.eventLoopMonitor !== undefined) {
      try {
        this.eventLoopMonitor.disable()
      } catch {
        // Ignore teardown failures on event loop histogram.
      }
      this.eventLoopMonitor = undefined
    }
  }

  async close(): Promise<void> {
    if (this.disposed) {
      await this.flushChain
      return
    }
    this.disposed = true
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    this.scheduleFlushImmediate()
    await this.flushChain
    this.disableEventLoopMonitor()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    this.flushSync()
    this.disableEventLoopMonitor()
  }

  private requeueFront(lines: readonly string[]): void {
    if (lines.length === 0) return
    this.pendingLogLines.unshift(...lines)
    if (this.pendingLogLines.length > MAX_PENDING_LOG_LINES) {
      const overflow = this.pendingLogLines.length - MAX_PENDING_LOG_LINES
      this.pendingLogLines.splice(0, overflow)
      this.droppedLogLines += overflow
    }
  }

  private appendLogLine(event: DiagnosticsEvent): void {
    if (this.logFilePath === undefined) return
    this.pendingLogLines.push(`${JSON.stringify(event)}\n`)
    if (this.pendingLogLines.length > MAX_PENDING_LOG_LINES) {
      const overflow = this.pendingLogLines.length - MAX_PENDING_LOG_LINES
      this.pendingLogLines.splice(0, overflow)
      this.droppedLogLines += overflow
    }
    if (this.flushIntervalMs <= 0) {
      this.scheduleFlushImmediate()
      return
    }
    if (this.flushTimer === undefined) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined
        this.scheduleFlushImmediate()
      }, this.flushIntervalMs)
      this.flushTimer.unref?.()
    }
  }

  private scheduleFlushImmediate(): void {
    if (this.logFilePath === undefined || this.pendingLogLines.length === 0) return
    const batch = this.pendingLogLines.splice(0, this.pendingLogLines.length)
    this.flushChain = this.flushChain
      .then(() => this.writeBatchAsync(batch))
      .catch(() => {
        // Errors are recorded in lastLogWriteError and remaining lines are re-queued.
      })
  }

  private async writeBatchAsync(batch: readonly string[]): Promise<void> {
    const filePath = this.logFilePath
    if (filePath === undefined || batch.length === 0) return
    this.asyncFlushActive = true
    const startGen = this.syncGeneration
    let chunkIndex = 0
    let chunks: LogWriteChunk[] = []
    try {
      if (!this.logDirReady) {
        await mkdir(dirname(filePath), { recursive: true })
        this.logDirReady = true
      }
      let activeBytes = this.syncGeneration === startGen ? this.currentLogBytes : undefined
      if (activeBytes === undefined) {
        try {
          activeBytes = (await stat(filePath)).size
        } catch (_statErr) {
          // Missing log file starts from zero bytes.
          activeBytes = 0
        }
        if (this.syncGeneration === startGen) {
          this.currentLogBytes = activeBytes
        }
      }
      chunks = buildLogWriteChunks(batch, activeBytes, this.maxLogFileBytes)
      for (; chunkIndex < chunks.length; chunkIndex += 1) {
        const chunk = chunks[chunkIndex]
        if (chunk === undefined) continue
        if (chunk.rotateBefore && this.prevLogFilePath !== undefined) {
          let shouldRotate = true
          if (this.syncGeneration !== startGen) {
            let actualBytes = 0
            try {
              actualBytes = (await stat(filePath)).size
            } catch (_statErr) {
              // Missing log file does not need rotation.
              actualBytes = 0
            }
            shouldRotate = actualBytes > 0 && actualBytes + chunk.bytes > this.maxLogFileBytes
            activeBytes = actualBytes
          }
          if (shouldRotate) {
            await rm(this.prevLogFilePath, { force: true })
            if (existsSync(filePath)) await rename(filePath, this.prevLogFilePath)
            activeBytes = 0
            if (this.syncGeneration === startGen) {
              this.currentLogBytes = 0
            }
          }
        }
        await appendFile(filePath, chunk.payload, { encoding: 'utf8', mode: 0o600 })
        activeBytes += chunk.bytes
        this.currentLogBytes = this.syncGeneration === startGen ? activeBytes : undefined
      }
      if (this.syncGeneration !== startGen) {
        this.currentLogBytes = undefined
      }
      this.lastLogWriteError = undefined
    } catch (error) {
      this.logDirReady = false
      this.currentLogBytes = undefined
      this.lastLogWriteError = error instanceof Error ? (error.message || error.name) : String(error)
      const remaining = chunks.length > 0
        ? chunks.slice(chunkIndex).flatMap(c => c.lines)
        : batch
      this.requeueFront(remaining)
    } finally {
      this.asyncFlushActive = false
    }
  }
}
