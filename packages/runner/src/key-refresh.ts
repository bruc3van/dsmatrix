/**
 * Shared guarded `/v1/enrollment` organisation key refresh helper for headless
 * runner daemon and managed Web/VD user session clients.
 */

import { API, PROTOCOL_HEADER, PROTOCOL_VERSION, type PublicKeyRecord } from '@dsmatrix/protocol'

let lastKeyRefreshWarnAt = 0

function warnKeyRefreshSkipped(reason: string): void {
  const now = Date.now()
  if (now - lastKeyRefreshWarnAt < 60_000) return
  lastKeyRefreshWarnAt = now
  console.warn(`[dsmatrix-runner] skipping unauthenticated key refresh: ${reason}`)
}

function isLoopbackOrigin(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return false
  }
}

export async function fetchGuardedEnrollmentKeys(params: {
  serverUrl: string
  existingKeys: readonly PublicKeyRecord[]
  fetchImpl: typeof fetch
  signal?: AbortSignal
  includeProtocolHeader?: boolean
}): Promise<PublicKeyRecord[] | undefined> {
  const baseUrl = params.serverUrl.replace(/\/+$/, '')
  const allowInsecure = process.env['DSMATRIX_RUNNER_ALLOW_INSECURE_KEY_REFRESH'] === '1'
  // Never replace pinned org trust anchors over unauthenticated non-loopback plaintext HTTP.
  if (!baseUrl.startsWith('https://') && !isLoopbackOrigin(baseUrl) && !allowInsecure) {
    warnKeyRefreshSkipped('serverUrl uses plaintext non-loopback HTTP; switch to HTTPS or set DSMATRIX_RUNNER_ALLOW_INSECURE_KEY_REFRESH=1 on a trusted isolated network')
    return undefined
  }
  const reqSignal = params.signal !== undefined
    ? AbortSignal.any([params.signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000)
  const res = await params.fetchImpl(baseUrl + API.enrollment, {
    method: 'GET',
    ...(params.includeProtocolHeader === true ? { headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) } } : {}),
    signal: reqSignal,
  })
  if (!res.ok) return undefined
  const body = (await res.json()) as { keys?: unknown }
  if (!Array.isArray(body.keys) || body.keys.length === 0) return undefined
  const nextKeys = body.keys.filter((k): k is PublicKeyRecord =>
    k !== null && typeof k === 'object'
    && typeof (k as Record<string, unknown>)['keyId'] === 'string'
    && typeof (k as Record<string, unknown>)['publicKey'] === 'string',
  )
  if (nextKeys.length === 0) return undefined
  if (params.existingKeys.length > 0 && !allowInsecure) {
    const pinned = new Set(params.existingKeys.map((k) => `${k.keyId}:${k.publicKey}`))
    if (!nextKeys.some((k) => pinned.has(`${k.keyId}:${k.publicKey}`))) {
      warnKeyRefreshSkipped('incoming /v1/enrollment key set has no overlap with currently pinned organisation keys')
      return undefined
    }
  }
  return nextKeys
}
