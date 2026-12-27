/**
 * Shared lease-monitoring & HTTP error classification for runner and device
 * task executors. Distinguishes definite lease/auth rejections (401/403/404/409)
 * from transient transport failures and enforces lease expiration using
 * monotonic elapsed time against server-provided TTL when available (immune to
 * +/- 5 minute device-proof clock skew).
 */

export class RunnerHttpError extends Error {
  readonly httpStatus: number
  readonly code?: string

  constructor(message: string, httpStatus: number, code?: string) {
    super(message)
    this.name = 'RunnerHttpError'
    this.httpStatus = httpStatus
    if (code !== undefined) this.code = code
  }
}

const DEFAULT_FALLBACK_LEASE_TTL_MS = 120_000
const TERMINAL_LEASE_STATUSES = new Set([401, 403, 404, 409])
const TERMINAL_LEASE_CODES = new Set([
  'lease_expired_or_mismatch',
  'runner_revoked',
  'runner_disabled',
  'device_revoked',
  'user_disabled',
  'session_revoked',
  'run_not_found',
  'invalid_token',
  'unauthorized',
  'forbidden',
  'sign-in-required',
  'device-revoked',
])

export function extractHttpStatus(err: unknown): number | undefined {
  if (err === null || typeof err !== 'object') return undefined
  const rec = err as { httpStatus?: unknown; status?: unknown }
  if (typeof rec.httpStatus === 'number' && Number.isFinite(rec.httpStatus)) return rec.httpStatus
  if (typeof rec.status === 'number' && Number.isFinite(rec.status)) return rec.status
  return undefined
}

export function extractErrorCode(err: unknown): string | undefined {
  if (err === null || typeof err !== 'object') return undefined
  const rec = err as { code?: unknown; kind?: unknown }
  if (typeof rec.code === 'string' && rec.code !== '') return rec.code
  if (typeof rec.kind === 'string' && rec.kind !== '') return rec.kind
  return undefined
}

export function isTerminalLeaseError(err: unknown): boolean {
  const status = extractHttpStatus(err)
  if (status !== undefined && TERMINAL_LEASE_STATUSES.has(status)) return true
  const code = extractErrorCode(err)
  if (code !== undefined && TERMINAL_LEASE_CODES.has(code)) return true
  return false
}

export interface LeaseMonitorOptions {
  initialLeaseExpiresAt: number
  initialLeaseTtlMs?: number
  heartbeatIntervalMs: number
  sendHeartbeat: (signal: AbortSignal) => Promise<{ leaseExpiresAt: number; leaseTtlMs?: number; cancel: boolean }>
  onCancel: () => void
  onLeaseLost: (reason: string) => void
  now?: () => number
  monotonicNow?: () => number
}

export interface LeaseMonitorHandle {
  stop(): void
  readonly leaseExpiresAt: number
}

export function createLeaseMonitor(options: LeaseMonitorOptions): LeaseMonitorHandle {
  const nowFn = options.now ?? Date.now
  const monoNow = options.monotonicNow ?? (() => performance.now())
  const intervalMs = Math.max(250, Math.floor(options.heartbeatIntervalMs))
  const hbAbort = new AbortController()
  let currentLeaseExpiresAt = options.initialLeaseExpiresAt
  let stopped = false
  let inFlight = false
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined

  const computeInitialDeadlineMono = (): number => {
    if (typeof options.initialLeaseTtlMs === 'number' && Number.isFinite(options.initialLeaseTtlMs) && options.initialLeaseTtlMs > 0) {
      return monoNow() + options.initialLeaseTtlMs
    }
    if (Number.isFinite(currentLeaseExpiresAt) && currentLeaseExpiresAt > 0) {
      return monoNow() + Math.max(0, currentLeaseExpiresAt - nowFn())
    }
    // Fail-closed: never run without a bounded lease deadline when server metadata is missing/invalid.
    return monoNow() + DEFAULT_FALLBACK_LEASE_TTL_MS
  }

  let deadlineMono = computeInitialDeadlineMono()

  const clearTimers = (): void => {
    clearInterval(hbTimer)
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer)
      deadlineTimer = undefined
    }
  }

  const triggerLeaseLost = (reason: string): void => {
    if (stopped) return
    stopped = true
    hbAbort.abort()
    clearTimers()
    options.onLeaseLost(reason)
  }

  const triggerCancel = (): void => {
    if (stopped) return
    stopped = true
    hbAbort.abort()
    clearTimers()
    options.onCancel()
  }

  const armDeadlineTimer = (): void => {
    if (stopped) return
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer)
      deadlineTimer = undefined
    }
    const remainingMs = Math.max(0, Math.ceil(deadlineMono - monoNow()))
    deadlineTimer = setTimeout(() => {
      triggerLeaseLost('lease_expired')
    }, remainingMs)
    deadlineTimer.unref?.()
  }

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return
    if (monoNow() >= deadlineMono) {
      triggerLeaseLost('lease_expired')
      return
    }
    inFlight = true
    try {
      const hb = await options.sendHeartbeat(hbAbort.signal)
      if (stopped) return
      let nextDeadlineMono = deadlineMono
      if (typeof hb.leaseTtlMs === 'number' && Number.isFinite(hb.leaseTtlMs) && hb.leaseTtlMs > 0) {
        nextDeadlineMono = Math.max(deadlineMono, monoNow() + hb.leaseTtlMs)
      } else if (typeof hb.leaseExpiresAt === 'number' && Number.isFinite(hb.leaseExpiresAt) && hb.leaseExpiresAt > currentLeaseExpiresAt) {
        nextDeadlineMono = Math.max(deadlineMono, monoNow() + Math.max(0, hb.leaseExpiresAt - nowFn()))
      }
      if (typeof hb.leaseExpiresAt === 'number' && Number.isFinite(hb.leaseExpiresAt) && hb.leaseExpiresAt > currentLeaseExpiresAt) {
        currentLeaseExpiresAt = hb.leaseExpiresAt
      }
      if (nextDeadlineMono > deadlineMono) {
        deadlineMono = nextDeadlineMono
        armDeadlineTimer()
      }
      if (hb.cancel) {
        triggerCancel()
      }
    } catch (err) {
      if (stopped) return
      if (isTerminalLeaseError(err)) {
        const code = extractErrorCode(err)
        const status = extractHttpStatus(err)
        triggerLeaseLost(code ?? (status !== undefined ? `http_${String(status)}` : 'lease_lost'))
        return
      }
      if (monoNow() >= deadlineMono) {
        triggerLeaseLost('lease_expired')
      }
    } finally {
      inFlight = false
    }
  }

  const hbTimer = setInterval(() => { void tick() }, intervalMs)
  hbTimer.unref?.()
  armDeadlineTimer()

  return {
    get leaseExpiresAt(): number {
      return currentLeaseExpiresAt
    },
    stop(): void {
      if (stopped) return
      stopped = true
      hbAbort.abort()
      clearTimers()
    },
  }
}
