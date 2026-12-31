/**
 * SSE stream error/completion extraction and gateway request outcome evaluation.
 * Extracted from proxy.ts to keep proxy module under the file-size ratchet.
 */

export interface SseLineMeta {
  readonly done?: boolean
  readonly stop?: string
  readonly error?: string
}

function readErrorCode(errObj: unknown): string | undefined {
  if (typeof errObj === 'string' && errObj.trim() !== '') return errObj.trim().slice(0, 128)
  if (errObj === null || typeof errObj !== 'object' || Array.isArray(errObj)) return undefined
  const rec = errObj as { type?: unknown; code?: unknown; message?: unknown }
  if (typeof rec.type === 'string' && rec.type.trim() !== '') return rec.type.trim().slice(0, 128)
  if (typeof rec.code === 'string' && rec.code.trim() !== '') return rec.code.trim().slice(0, 128)
  if (typeof rec.message === 'string' && rec.message.trim() !== '') return rec.message.trim().slice(0, 128)
  return 'stream_error'
}

export function extractSseParsedMeta(parsed: Record<string, unknown>): SseLineMeta {
  let done = false
  let stop: string | undefined
  let error: string | undefined

  const type = typeof parsed['type'] === 'string' ? parsed['type'] : undefined
  const resp = parsed['response'] !== null && typeof parsed['response'] === 'object' && !Array.isArray(parsed['response'])
    ? parsed['response'] as Record<string, unknown>
    : undefined

  if (parsed['error'] !== undefined && parsed['error'] !== null) {
    error = readErrorCode(parsed['error'])
  } else if (type === 'error') {
    error = readErrorCode(parsed['error'] ?? parsed['message'] ?? 'stream_error')
  } else if (type === 'response.failed') {
    done = true
    error = readErrorCode(resp?.['error'] ?? 'response_failed')
  } else if (type === 'response.incomplete') {
    done = true
    const details = resp?.['incomplete_details']
    const reason = details !== null && typeof details === 'object' && !Array.isArray(details)
      ? (details as { reason?: unknown }).reason
      : undefined
    error = typeof reason === 'string' && reason.trim() !== '' ? reason.trim().slice(0, 128) : 'response_incomplete'
  }

  if (type === 'response.completed' || type === 'response.done' || type === 'message_stop') {
    done = true
    if (typeof resp?.['status'] === 'string') stop = resp['status']
  }

  const choices = parsed['choices']
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (choice !== null && typeof choice === 'object') {
        const fr = (choice as { finish_reason?: unknown }).finish_reason
        if (typeof fr === 'string' && fr !== '') {
          stop ??= fr
          break
        }
      }
    }
  }

  return {
    ...(done ? { done: true } : {}),
    ...(stop !== undefined ? { stop } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

export function evaluateGatewayOutcome(input: {
  readonly upstreamOk: boolean
  readonly upstreamStatus: number
  readonly isEventStream: boolean
  readonly cut: boolean
  readonly idleTimedOut: boolean
  readonly done: boolean
  readonly stop?: string
  readonly error?: string
  readonly totalTokens: number
}): {
  readonly ok: boolean
  readonly interrupted: boolean
  readonly countUsage: boolean
  readonly failureReason: string | null
} {
  const interrupted = input.cut && !input.done
  const hasError = input.error !== undefined && input.error !== ''
  const hasStop = input.stop !== undefined && input.stop !== ''
  const incompleteStream = input.isEventStream && input.upstreamOk && !input.cut && !input.done && !hasStop && !hasError
  const ok = input.upstreamOk && !interrupted && !hasError && !incompleteStream
  const countUsage = ok || input.totalTokens > 0
  if (ok) {
    return { ok: true, interrupted, countUsage, failureReason: null }
  }
  const failureReason = input.idleTimedOut
    ? 'upstream_timeout'
    : interrupted
      ? 'stream_interrupted'
      : hasError
        ? (input.error as string)
        : incompleteStream
          ? 'stream_incomplete'
          : 'upstream_' + String(input.upstreamStatus)
  return { ok: false, interrupted, countUsage, failureReason }
}
