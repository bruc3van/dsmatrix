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
  leaseAcquiredMono?: number
  heartbeatIntervalMs: number
  sendHeartbeat: (signal: AbortSignal) => Promise<{ leaseExpiresAt: number; leaseTtlMs?: number; cancel: boolean }>
  onCancel: () => void
  onLeaseLost: (reason: string) => void
  now?: () => number
  monotonicNow?: () => number
}

export interface LeaseMonitorHandle {
  stop(): void
  verifyNow(): Promise<boolean>
  remainingMs(): number
  readonly leaseExpiresAt: number
  readonly isLost: boolean
  readonly isCancelled: boolean
  readonly lostReason: string | undefined
}

export type CompletionDeliveryOutcome<T> =
  | { readonly status: 'delivered'; readonly response: T }
  | { readonly status: 'lease_lost'; readonly error: unknown }
  | { readonly status: 'pending_confirmation'; readonly error: unknown }

export async function submitCompletionWithRetry<T>(options: {
  submit: (signal?: AbortSignal) => Promise<T>
  getRemainingLeaseMs: () => number
  isLeaseLost: () => boolean
  maxAttempts?: number
  initialDelayMs?: number
  maxDelayMs?: number
  signal?: AbortSignal
}): Promise<CompletionDeliveryOutcome<T>> {
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 6))
  let delayMs = Math.max(50, Math.floor(options.initialDelayMs ?? 250))
  const maxDelayMs = Math.max(delayMs, Math.floor(options.maxDelayMs ?? 4_000))
  let lastError: unknown

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (options.isLeaseLost()) {
      return { status: 'lease_lost', error: lastError ?? new Error('lease_lost') }
    }
    try {
      const response = await options.submit(options.signal)
      return { status: 'delivered', response }
    } catch (err) {
      lastError = err
      if (isTerminalLeaseError(err)) {
        return { status: 'lease_lost', error: err }
      }
      if (attempt + 1 >= maxAttempts || options.isLeaseLost() || options.signal?.aborted === true) {
        break
      }
      const remaining = options.getRemainingLeaseMs()
      if (remaining <= 200) break
      const waitMs = Math.min(delayMs, maxDelayMs, Math.max(50, Math.floor(remaining - 100)))
      delayMs = Math.min(maxDelayMs, delayMs * 2)
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(() => {
          options.signal?.removeEventListener('abort', onAbort)
          resolveWait()
        }, waitMs)
        const onAbort = (): void => {
          clearTimeout(timer)
          resolveWait()
        }
        options.signal?.addEventListener('abort', onAbort, { once: true })
        timer.unref?.()
      })
    }
  }
  return { status: 'pending_confirmation', error: lastError }
}

export function createLeaseMonitor(options: LeaseMonitorOptions): LeaseMonitorHandle {
  const nowFn = options.now ?? Date.now
  const monoNow = options.monotonicNow ?? (() => performance.now())
  const intervalMs = Math.max(250, Math.floor(options.heartbeatIntervalMs))
  const hbAbort = new AbortController()
  let currentLeaseExpiresAt = options.initialLeaseExpiresAt
  let stopped = false
  let lost = false
  let cancelled = false
  let lostReason: string | undefined
  let inFlightPromise: Promise<boolean> | undefined
  let hbTimer: ReturnType<typeof setInterval> | undefined
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined

  const computeInitialDeadlineMono = (): number => {
    const acquiredMono = options.leaseAcquiredMono ?? monoNow()
    if (options.initialLeaseTtlMs !== undefined) {
      if (typeof options.initialLeaseTtlMs === 'number' && Number.isFinite(options.initialLeaseTtlMs) && options.initialLeaseTtlMs > 0) {
        return acquiredMono + options.initialLeaseTtlMs
      }
      // Explicit zero/negative/NaN leaseTtlMs means no remaining lease window (fail-closed).
      return acquiredMono
    }
    if (Number.isFinite(currentLeaseExpiresAt) && currentLeaseExpiresAt > 0) {
      return monoNow() + Math.max(0, currentLeaseExpiresAt - nowFn())
    }
    // Fail-closed: missing/invalid lease TTL and expiresAt must not grant an unverified execution window.
    return acquiredMono
  }

  let deadlineMono = computeInitialDeadlineMono()

  const clearTimers = (): void => {
    if (hbTimer !== undefined) {
      clearInterval(hbTimer)
      hbTimer = undefined
    }
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer)
      deadlineTimer = undefined
    }
  }

  const triggerLeaseLost = (reason: string): void => {
    if (stopped) return
    stopped = true
    lost = true
    lostReason = reason
    hbAbort.abort()
    clearTimers()
    options.onLeaseLost(reason)
  }

  const triggerCancel = (): void => {
    if (stopped) return
    cancelled = true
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

  const tick = async (): Promise<boolean> => {
    if (stopped) return !lost
    if (inFlightPromise !== undefined) return inFlightPromise
    if (monoNow() >= deadlineMono) {
      triggerLeaseLost('lease_expired')
      return false
    }
    const runTick = (async (): Promise<boolean> => {
      try {
        const reqStartedMono = monoNow()
        const hb = await options.sendHeartbeat(hbAbort.signal)
        if (stopped) return !lost
        let nextDeadlineMono = deadlineMono
        if (typeof hb.leaseTtlMs === 'number' && Number.isFinite(hb.leaseTtlMs) && hb.leaseTtlMs > 0) {
          nextDeadlineMono = Math.max(deadlineMono, reqStartedMono + hb.leaseTtlMs)
        } else if (typeof hb.leaseExpiresAt === 'number' && Number.isFinite(hb.leaseExpiresAt) && hb.leaseExpiresAt > currentLeaseExpiresAt) {
          nextDeadlineMono = Math.max(deadlineMono, reqStartedMono + Math.max(0, hb.leaseExpiresAt - nowFn()))
        }
        if (typeof hb.leaseExpiresAt === 'number' && Number.isFinite(hb.leaseExpiresAt) && hb.leaseExpiresAt > currentLeaseExpiresAt) {
          currentLeaseExpiresAt = hb.leaseExpiresAt
        }
        if (nextDeadlineMono > deadlineMono) {
          deadlineMono = nextDeadlineMono
          armDeadlineTimer()
        }
        if (hb.cancel && !cancelled) {
          triggerCancel()
        }
        return !lost
      } catch (err) {
        if (stopped) return !lost
        if (isTerminalLeaseError(err)) {
          const code = extractErrorCode(err)
          const status = extractHttpStatus(err)
          triggerLeaseLost(code ?? (status !== undefined ? `http_${String(status)}` : 'lease_lost'))
          return false
        }
        if (monoNow() >= deadlineMono) {
          triggerLeaseLost('lease_expired')
          return false
        }
        return false
      } finally {
        inFlightPromise = undefined
      }
    })()
    inFlightPromise = runTick
    return runTick
  }

  if (monoNow() >= deadlineMono) {
    lost = true
    lostReason = 'lease_expired'
    stopped = true
    hbAbort.abort()
    queueMicrotask(() => {
      options.onLeaseLost('lease_expired')
    })
  } else {
    hbTimer = setInterval(() => { void tick() }, intervalMs)
    hbTimer.unref?.()
    armDeadlineTimer()
  }

  return {
    get leaseExpiresAt(): number {
      return currentLeaseExpiresAt
    },
    get isLost(): boolean {
      return lost
    },
    get isCancelled(): boolean {
      return cancelled
    },
    get lostReason(): string | undefined {
      return lostReason
    },
    remainingMs(): number {
      if (lost) return 0
      return Math.max(0, deadlineMono - monoNow())
    },
    async verifyNow(): Promise<boolean> {
      if (lost || monoNow() >= deadlineMono) {
        triggerLeaseLost('lease_expired')
        return false
      }
      return tick()
    },
    stop(): void {
      if (stopped) return
      stopped = true
      hbAbort.abort()
      clearTimers()
    },
  }
}
