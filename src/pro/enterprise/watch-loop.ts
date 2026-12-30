/**
 * Long-poll watch state machine with backoff, fast-return throttling,
 * server-busy Retry-After handling, and clean abort lifecycle.
 * Pure Node module: must never import `electron`.
 */

import { DeviceKeyDecryptionError } from '../security/secret-codec.ts'
import { SessionError, type ServerSession } from './server-session.ts'
import { DEFAULT_OFFLINE_RETRY_BASE_MS, DEFAULT_OFFLINE_RETRY_MAX_MS } from './offline-policy.ts'

export type WatchSyncOutcome = 'applied' | 'partial' | 'unchanged' | 'failed' | 'unavailable'

export interface WatchLoopRunner {
  run(tick: () => Promise<WatchSyncOutcome>, onTerminalError: (error: SessionError) => Promise<void>): Promise<void>
  abort(): void
}

export function createWatchLoopRunner(deps: {
  readonly isStopped: () => boolean
  readonly isRetired?: () => boolean
  readonly getServerSession: () => ServerSession | undefined
  readonly getCachedRevision: () => number | undefined
  readonly isOffline: () => boolean
  readonly hasUsableServerCache: (now?: number) => boolean
  readonly zh?: (chinese: string, english: string) => string
  readonly triggerMissingSession: () => Promise<void>
  readonly onDeviceKeyDecryptionError?: (error: DeviceKeyDecryptionError) => Promise<void>
  readonly onBackOnline: () => void
  readonly onWentOffline: (error: unknown) => void
  readonly onChecked: (at: number) => void
  readonly uploadDenials: () => Promise<void>
  readonly watchMinIntervalMs?: number | undefined
  readonly offlineRetryBaseMs?: number | undefined
  readonly offlineRetryMaxMs?: number | undefined
}): WatchLoopRunner {
  let watchAbort: AbortController | undefined
  let activeRun: Promise<void> | undefined

  const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> => {
    if (signal.aborted || ms <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      const onAbort = (): void => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      timer.unref()
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  const isDone = (): boolean => deps.isStopped() || deps.isRetired?.() === true

  const executeRun = async (
    tick: () => Promise<WatchSyncOutcome>,
    onTerminalError: (error: SessionError) => Promise<void>,
  ): Promise<void> => {
    let failures = 0
    let fastReturns = 0
    const minIntervalMs = deps.watchMinIntervalMs ?? 1_000
    while (!isDone()) {
      const current = deps.getServerSession()
      const revision = deps.getCachedRevision()
      if (current !== undefined && !current.isSignedIn()) {
        await deps.triggerMissingSession()
        return
      }
      const controller = new AbortController()
      watchAbort = controller
      try {
        if (current === undefined || revision === undefined) {
          await abortableSleep(deps.offlineRetryBaseMs ?? 30_000, controller.signal)
          continue
        }
        const wasOffline = deps.isOffline()
        const startedAt = Date.now()
        try {
          const answer = await current.watch(revision, controller.signal)
          if (isDone()) return
          const elapsedMs = Date.now() - startedAt
          let appliedUpdate = false
          if (wasOffline || answer.changed) {
            const outcome = await tick()
            if (isDone()) return
            if (outcome === 'failed') {
              failures += 1
              const base = deps.offlineRetryBaseMs ?? DEFAULT_OFFLINE_RETRY_BASE_MS
              const max = deps.offlineRetryMaxMs ?? DEFAULT_OFFLINE_RETRY_MAX_MS
              const delay = Math.min(max, base * 2 ** Math.min(failures - 1, 3))
              await abortableSleep(delay, controller.signal)
              continue
            }
            failures = 0
            appliedUpdate = answer.changed && outcome === 'applied'
          } else {
            failures = 0
            deps.onBackOnline()
            deps.onChecked(Date.now())
            await deps.uploadDenials()
          }
          if (minIntervalMs > 0) {
            let waitMs = minIntervalMs
            if (appliedUpdate) {
              fastReturns = 0
            } else if (elapsedMs < minIntervalMs) {
              fastReturns += 1
              const max = deps.offlineRetryMaxMs ?? DEFAULT_OFFLINE_RETRY_MAX_MS
              const backoff = Math.min(max, minIntervalMs * 2 ** Math.min(fastReturns - 1, 5))
              waitMs = backoff + Math.floor(Math.random() * Math.min(500, Math.ceil(backoff * 0.25)))
            } else {
              fastReturns = 0
            }
            await abortableSleep(waitMs, controller.signal)
          }
        } catch (error) {
          if (isDone() || (error instanceof SessionError && error.kind === 'cancelled')) return
          if (error instanceof DeviceKeyDecryptionError && deps.onDeviceKeyDecryptionError !== undefined) {
            await deps.onDeviceKeyDecryptionError(error)
            return
          }
          failures += 1
          fastReturns = 0
          const clockSkewNow = error instanceof SessionError && error.code === 'clock_skew' && error.serverTime !== undefined
            ? Math.max(Date.now(), error.serverTime)
            : undefined
          if (error instanceof SessionError && (error.kind === 'device-revoked' || error.kind === 'sign-in-required' || (error.code === 'clock_skew' && !deps.hasUsableServerCache(clockSkewNow)))) {
            await onTerminalError(error)
            return
          }
          const unsupportedWatch = error instanceof SessionError && (error.httpStatus === 404 || /HTTP 404\b/.test(error.message))
          const serverBusy = error instanceof SessionError && error.httpStatus === 503 && error.retryAfterMs !== undefined
          if (
            error instanceof SessionError
            && error.kind === 'network'
            && error.code !== 'clock_skew'
            && !unsupportedWatch
            && !serverBusy
            && (deps.isOffline() || failures >= 2)
            && !deps.hasUsableServerCache(Date.now())
          ) {
            const msg = deps.zh !== undefined
              ? deps.zh('离线宽限期已过期，请重新连接组织服务器。', 'Offline grace period expired; reconnect to the organisation server.')
              : 'Offline grace period expired; reconnect to the organisation server.'
            await onTerminalError(new SessionError('sign-in-required', msg, { code: 'offline_expired' }))
            return
          }
          if (!unsupportedWatch && !serverBusy) deps.onWentOffline(error)
          const base = deps.offlineRetryBaseMs ?? DEFAULT_OFFLINE_RETRY_BASE_MS
          const max = deps.offlineRetryMaxMs ?? DEFAULT_OFFLINE_RETRY_MAX_MS
          const delay = serverBusy
            ? (error.retryAfterMs ?? base) + Math.floor(Math.random() * Math.min(2_000, Math.max(250, Math.ceil((error.retryAfterMs ?? base) * 0.25))))
            : unsupportedWatch
              ? Math.min(300_000, 15_000 * 2 ** Math.min(failures, 4))
              : Math.min(max, base * 2 ** Math.min(failures - 1, 3))
          await abortableSleep(delay, controller.signal)
        }
      } finally {
        if (watchAbort === controller) watchAbort = undefined
      }
    }
  }

  return {
    abort() {
      watchAbort?.abort()
      watchAbort = undefined
    },
    run(tick, onTerminalError) {
      if (activeRun !== undefined) return activeRun
      const currentRun = executeRun(tick, onTerminalError).finally(() => {
        if (activeRun === currentRun) activeRun = undefined
      })
      activeRun = currentRun
      return currentRun
    },
  }
}
