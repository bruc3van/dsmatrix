import type {
  BrowserPoolCloseResponse,
  BrowserPoolInteractRequest,
  BrowserPoolInteractResponse,
  BrowserPoolNavigateRequest,
  BrowserPoolNavigateResponse,
  BrowserPoolScreenshotRequest,
  BrowserPoolScreenshotResponse,
} from '@dsmatrix/protocol'
import type { NetworkEgressPolicy } from '@dsmatrix/security-policy'

export interface BrowserPoolClientOptions {
  baseUrl: string
  token: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface BrowserPoolBlockedEventPayload {
  sessionId: string
  method: string
  hostname: string
  port: number
  protocol: string
  ruleId: string
  reason: string
  resolvedIps?: readonly string[]
  at: number
}

export class BrowserPoolClientError extends Error {
  readonly status: number
  readonly code: string
  readonly blockedEvents?: readonly BrowserPoolBlockedEventPayload[]
  constructor(
    status: number,
    code: string,
    message?: string,
    blockedEvents?: readonly BrowserPoolBlockedEventPayload[],
  ) {
    super(message ?? code)
    this.status = status
    this.code = code
    if (blockedEvents !== undefined && blockedEvents.length > 0) {
      this.blockedEvents = blockedEvents
    }
  }
}

export interface BrowserPoolClientNavigateResult extends BrowserPoolNavigateResponse {
  blockedEvents?: BrowserPoolBlockedEventPayload[]
  expiresAt?: number
  sessionExpiresAt?: number
}

export interface BrowserPoolClientInteractResult extends BrowserPoolInteractResponse {
  blockedEvents?: BrowserPoolBlockedEventPayload[]
  expiresAt?: number
  sessionExpiresAt?: number
}

export interface BrowserPoolClientScreenshotResult extends BrowserPoolScreenshotResponse {
  blockedEvents?: BrowserPoolBlockedEventPayload[]
  expiresAt?: number
  sessionExpiresAt?: number
}

export interface BrowserPoolClient {
  navigate(req: BrowserPoolNavigateRequest & { egressPolicy?: NetworkEgressPolicy | null; signal?: AbortSignal }): Promise<BrowserPoolClientNavigateResult>
  interact(req: BrowserPoolInteractRequest & { egressPolicy?: NetworkEgressPolicy | null; signal?: AbortSignal }): Promise<BrowserPoolClientInteractResult>
  screenshot(req: BrowserPoolScreenshotRequest & { signal?: AbortSignal }): Promise<BrowserPoolClientScreenshotResult>
  closeSession(browserSessionId: string): Promise<BrowserPoolCloseResponse>
  health(): Promise<{ ok: boolean; activeSessions: number; maxSessions: number; sessionTtlMs?: number; idleTimeoutMs?: number } | null>
}

export function createBrowserPoolClient(options: BrowserPoolClientOptions): BrowserPoolClient {
  const baseUrl = options.baseUrl.replace(/\/+$/u, '')
  const doFetch = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 70_000

  const callJson = async <T>(
    method: string,
    path: string,
    body?: unknown,
    reqTimeoutMs = timeoutMs,
    signal?: AbortSignal,
  ): Promise<T> => {
    const combinedSignal = signal !== undefined
      ? AbortSignal.any([AbortSignal.timeout(reqTimeoutMs), signal])
      : AbortSignal.timeout(reqTimeoutMs)
    const res = await doFetch(baseUrl + path, {
      method,
      headers: {
        authorization: `Bearer ${options.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: combinedSignal,
    })
    const text = await res.text()
    let parsed: Record<string, unknown> = {}
    if (text.trim() !== '') {
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch (_nonJsonErr) {
        // Non-JSON error body is surfaced via HTTP status code below.
      }
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>
      }
    }
    if (!res.ok) {
      const code = typeof parsed['error'] === 'string' ? parsed['error'] : `http_${String(res.status)}`
      const message = typeof parsed['message'] === 'string' ? parsed['message'] : code
      const blocked = Array.isArray(parsed['blockedEvents'])
        ? parsed['blockedEvents'] as BrowserPoolBlockedEventPayload[]
        : undefined
      throw new BrowserPoolClientError(res.status, code, message, blocked)
    }
    return parsed as T
  }

  return {
    navigate(req) {
      return callJson<BrowserPoolClientNavigateResult>('POST', '/v1/sessions/navigate', {
        ...(req.browserSessionId !== undefined ? { sessionId: req.browserSessionId } : {}),
        url: req.url,
        ...(req.waitUntil !== undefined ? { waitUntil: req.waitUntil } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.egressPolicy !== undefined ? { egressPolicy: req.egressPolicy } : {}),
      }, timeoutMs, req.signal)
    },
    interact(req) {
      return callJson<BrowserPoolClientInteractResult>(
        'POST',
        `/v1/sessions/${encodeURIComponent(req.browserSessionId)}/interact`,
        {
          action: req.action,
          ...(req.selector !== undefined ? { selector: req.selector } : {}),
          ...(req.text !== undefined ? { text: req.text } : {}),
          ...(req.key !== undefined ? { key: req.key } : {}),
          ...(req.deltaY !== undefined ? { deltaY: req.deltaY } : {}),
          ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
          ...(req.egressPolicy !== undefined ? { egressPolicy: req.egressPolicy } : {}),
        },
        timeoutMs,
        req.signal,
      )
    },
    screenshot(req) {
      return callJson<BrowserPoolClientScreenshotResult>(
        'POST',
        `/v1/sessions/${encodeURIComponent(req.browserSessionId)}/screenshot`,
        { fullPage: req.fullPage === true },
        timeoutMs,
        req.signal,
      )
    },
    closeSession(browserSessionId) {
      return callJson<BrowserPoolCloseResponse>(
        'DELETE',
        `/v1/sessions/${encodeURIComponent(browserSessionId)}`,
      )
    },
    async health() {
      try {
        const res = await doFetch(baseUrl + '/healthz', { signal: AbortSignal.timeout(Math.min(3_000, timeoutMs)) })
        if (!res.ok) return null
        const parsed = await res.json() as {
          ok?: boolean
          activeSessions?: number
          maxSessions?: number
          sessionTtlMs?: number
          idleTimeoutMs?: number
        }
        if (parsed.ok !== true) return null
        return {
          ok: true,
          activeSessions: typeof parsed.activeSessions === 'number' ? parsed.activeSessions : 0,
          maxSessions: typeof parsed.maxSessions === 'number' ? parsed.maxSessions : 0,
          ...(typeof parsed.sessionTtlMs === 'number' ? { sessionTtlMs: parsed.sessionTtlMs } : {}),
          ...(typeof parsed.idleTimeoutMs === 'number' ? { idleTimeoutMs: parsed.idleTimeoutMs } : {}),
        }
      } catch (_healthErr) {
        // Health check is best-effort metadata.
        return null
      }
    },
  }
}
