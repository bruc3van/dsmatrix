/**
 * Offline grace adjudication, employee-facing failure explanations, and
 * exponential-backoff reconnect timer management for `EnterpriseController`.
 * Pure Node module: must never import `electron`.
 */

import { usableOffline, type DesiredState } from '@dsmatrix/protocol'
import { SessionError } from './server-session.ts'

export const DEFAULT_OFFLINE_RETRY_BASE_MS = 10_000
export const DEFAULT_OFFLINE_RETRY_MAX_MS = 30_000
export const CLOCK_ROLLBACK_TOLERANCE_MS = 5 * 60_000

export interface CachedDesiredStateLike {
  readonly state: DesiredState
  readonly receivedAt: number
  readonly source: 'file' | 'server'
}

export function formatErrorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function isServerCacheUsableOffline<T extends CachedDesiredStateLike>(
  cached: T | undefined,
  now = Date.now(),
): cached is T {
  if (cached === undefined || cached.source !== 'server') return false
  if (!Number.isFinite(now) || !Number.isFinite(cached.receivedAt)) return false
  if (now + CLOCK_ROLLBACK_TOLERANCE_MS < cached.receivedAt) return false
  const issuedAtMs = Date.parse(cached.state.issuedAt)
  if (Number.isFinite(issuedAtMs) && now + CLOCK_ROLLBACK_TOLERANCE_MS < issuedAtMs) return false
  // Anchor offline grace to the signed issuedAt so tampering with local receivedAt cannot extend it indefinitely.
  const effectiveAnchor = Number.isFinite(issuedAtMs)
    ? Math.min(cached.receivedAt, issuedAtMs + CLOCK_ROLLBACK_TOLERANCE_MS)
    : cached.receivedAt
  return usableOffline(cached.state, effectiveAnchor, now)
}

/** Session errors are already employee-facing; anything else needs a safe explanation around its technical detail. */
export function explainEnterpriseSyncFailure(error: unknown, zh: (chinese: string, english: string) => string): string {
  if (error instanceof SessionError) return error.message
  return zh(
    '同步企业配置时发生意外错误。客户端会稍后重试；如果仍然失败，请联系管理员/IT。',
    'An unexpected error occurred while synchronising the organisation configuration. The client will retry; if this keeps happening, contact your administrator/IT.')
    + ' (' + formatErrorDetail(error) + ')'
}

export function explainEnterpriseJoinFailure(error: unknown, zh: (chinese: string, english: string) => string): string {
  if (error instanceof SessionError) return error.message
  return zh(
    '没有加入组织。请检查加入地址后重试；如果仍然失败，请联系管理员/IT。',
    'The organisation was not joined. Check the join address and try again; if it still fails, contact your administrator/IT.')
    + ' (' + formatErrorDetail(error) + ')'
}

export interface OfflineBackoffController {
  reason(): string | undefined
  isOffline(): boolean
  wentOffline(error: unknown): void
  backOnline(): void
  scheduleRetry(): void
  clearTimer(): void
}

export function createOfflineBackoffController(deps: {
  readonly zh: (chinese: string, english: string) => string
  readonly isStopped: () => boolean
  readonly triggerPoll: () => void
  readonly hasPollTick: () => boolean
  readonly onBackOnline?: () => void
  readonly onStatusChanged?: () => void
  readonly offlineRetryBaseMs?: number | undefined
  readonly offlineRetryMaxMs?: number | undefined
}): OfflineBackoffController {
  let offlineReason: string | undefined
  let offlineFailures = 0
  let retryTimer: NodeJS.Timeout | undefined

  const clearTimer = (): void => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
  }

  const scheduleRetry = (): void => {
    if (deps.isStopped() || offlineReason === undefined || !deps.hasPollTick() || retryTimer !== undefined) return
    const base = deps.offlineRetryBaseMs ?? DEFAULT_OFFLINE_RETRY_BASE_MS
    const max = deps.offlineRetryMaxMs ?? DEFAULT_OFFLINE_RETRY_MAX_MS
    const delay = Math.min(max, base * 2 ** Math.min(offlineFailures, 3))
    offlineFailures += 1
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (!deps.isStopped() && offlineReason !== undefined) deps.triggerPoll()
    }, delay)
    retryTimer.unref()
  }

  return {
    reason: () => offlineReason,
    isOffline: () => offlineReason !== undefined,
    wentOffline(error: unknown) {
      const nextReason = deps.zh('正在使用上次的配置。', 'Using the last configuration. ')
        + explainEnterpriseSyncFailure(error, deps.zh)
      const changed = offlineReason !== nextReason
      offlineReason = nextReason
      scheduleRetry()
      if (changed) deps.onStatusChanged?.()
    },
    backOnline() {
      const wasOffline = offlineReason !== undefined
      offlineReason = undefined
      offlineFailures = 0
      clearTimer()
      if (wasOffline) {
        deps.onBackOnline?.()
        deps.onStatusChanged?.()
      }
    },
    scheduleRetry,
    clearTimer,
  }
}
