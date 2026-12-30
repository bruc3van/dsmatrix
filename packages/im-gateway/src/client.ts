/**
 * Typed HTTP client used by `apps/server` to talk to `@dsmatrix/im-gateway`
 * strictly over the isolated `dsmatrix-im-net` network.
 * @module @dsmatrix/im-gateway/client
 */

import type {
  DeliveryOutcome,
  DoctorReport,
  ImChannelCapabilities,
  OutboundTarget,
  ProvisionPollResult,
  ProvisionSession,
  SemanticOutboundEnvelope,
} from '@dsmatrix/im-adapters'

export interface ImGatewayClientOptions {
  readonly url: string
  readonly token: string
  readonly fetchImpl?: typeof fetch
}

export interface ImGatewayHealthResponse {
  readonly ok: boolean
  readonly instanceId: string
  readonly poolTag: string
  readonly maxAccounts: number
  readonly activeAccounts: number
  readonly capabilities: Record<string, ImChannelCapabilities>
}

export interface ImGatewayClient {
  health(): Promise<ImGatewayHealthResponse>
  wake(): Promise<boolean>
  deliver(
    accountId: string,
    target: OutboundTarget,
    envelope: SemanticOutboundEnvelope,
    signal?: AbortSignal,
  ): Promise<DeliveryOutcome>
  startProvision(input: {
    provider: string
    label?: string
    product?: string
    endpoints?: Record<string, string>
  }): Promise<ProvisionSession & { instanceId?: string }>
  pollProvision(sessionId: string): Promise<ProvisionPollResult>
  doctor(input: {
    accountId?: string
    provider: string
    credentials: Record<string, string>
    endpoints?: Record<string, string>
    enabled?: boolean
  }): Promise<DoctorReport>
  listGroups(accountId: string): Promise<ReadonlyArray<{ readonly chatId: string; readonly name: string }>>
}

export function createImGatewayClient(options: ImGatewayClientOptions): ImGatewayClient {
  const baseUrl = options.url.replace(/\/+$/u, '')
  const fetchImpl = options.fetchImpl ?? fetch

  const headers = (hasBody: boolean): Record<string, string> => ({
    authorization: `Bearer ${options.token}`,
    ...(hasBody ? { 'content-type': 'application/json' } : {}),
  })

  return {
    async health(): Promise<ImGatewayHealthResponse> {
      const res = await fetchImpl(`${baseUrl}/gateway/health`, {
        method: 'GET',
        headers: headers(false),
        signal: AbortSignal.timeout(5_000),
      })
      if (!res.ok) throw new Error(`im_gateway_health_failed:${String(res.status)}`)
      return await res.json() as ImGatewayHealthResponse
    },

    async wake(): Promise<boolean> {
      try {
        const res = await fetchImpl(`${baseUrl}/gateway/wake`, {
          method: 'POST',
          headers: headers(true),
          body: '{}',
          signal: AbortSignal.timeout(3_000),
        })
        return res.ok
      } catch (_wakeErr) {
        // Periodic reconcile converges state even when an immediate wake fails.
        return false
      }
    },

    async deliver(accountId, target, envelope, signal): Promise<DeliveryOutcome> {
      try {
        const timeoutMs = envelope.kind === 'attachment' ? 75_000 : 15_000
        const timeoutSignal = AbortSignal.timeout(timeoutMs)
        const reqSignal = signal !== undefined ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal
        const res = await fetchImpl(`${baseUrl}/gateway/deliver`, {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({ accountId, target, envelope }),
          signal: reqSignal,
        })
        if (!res.ok) {
          return { outcome: res.status >= 500 || res.status === 429 ? 'retryable' : 'permanent_error', errorCode: `gateway_http_${String(res.status)}` }
        }
        return await res.json() as DeliveryOutcome
      } catch (err) {
        return { outcome: 'retryable', errorCode: err instanceof Error ? err.message.slice(0, 80) : 'gateway_unreachable' }
      }
    },

    async startProvision(input): Promise<ProvisionSession & { instanceId?: string }> {
      const res = await fetchImpl(`${baseUrl}/gateway/provision/start`, {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(12_000),
      })
      const data = await res.json().catch(() => ({})) as Record<string, unknown>
      if (!res.ok) {
        throw new Error(typeof data['error'] === 'string' ? data['error'] : `provision_start_failed:${String(res.status)}`)
      }
      const sessionId = typeof data['sessionId'] === 'string' ? data['sessionId'] : ''
      const qrContent = typeof data['qrContent'] === 'string' ? data['qrContent'] : ''
      const expiresAt = typeof data['expiresAt'] === 'number' ? data['expiresAt'] : 0
      if (sessionId === '' || qrContent === '' || expiresAt <= 0) {
        throw new Error('provision_start_invalid_response')
      }
      const instanceId = typeof data['instanceId'] === 'string' && data['instanceId'] !== '' ? data['instanceId'] : undefined
      const userCode = typeof data['userCode'] === 'string' && data['userCode'] !== '' ? data['userCode'] : undefined
      return {
        sessionId,
        qrContent,
        expiresAt,
        ...(userCode !== undefined ? { userCode } : {}),
        ...(instanceId !== undefined ? { instanceId } : {}),
      }
    },

    async pollProvision(sessionId): Promise<ProvisionPollResult> {
      const res = await fetchImpl(`${baseUrl}/gateway/provision/poll/${encodeURIComponent(sessionId)}`, {
        method: 'GET',
        headers: headers(false),
        signal: AbortSignal.timeout(12_000),
      })
      return await res.json() as ProvisionPollResult
    },

    async doctor(input): Promise<DoctorReport> {
      const res = await fetchImpl(`${baseUrl}/gateway/doctor`, {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(12_000),
      })
      if (!res.ok) {
        return { status: 'error', issues: [{ code: `http_${String(res.status)}`, message: '诊断请求失败' }] }
      }
      return await res.json() as DoctorReport
    },

    async listGroups(accountId): Promise<ReadonlyArray<{ readonly chatId: string; readonly name: string }>> {
      const res = await fetchImpl(`${baseUrl}/gateway/accounts/${encodeURIComponent(accountId)}/groups`, {
        method: 'GET',
        headers: headers(false),
        signal: AbortSignal.timeout(10_000),
      })
      const data = await res.json().catch(() => ({})) as { groups?: Array<{ chatId: string; name: string }>; error?: string }
      if (!res.ok) {
        throw new Error(typeof data.error === 'string' && data.error !== '' ? data.error : `gateway_list_groups_http_${String(res.status)}`)
      }
      return Array.isArray(data.groups) ? data.groups : []
    },
  }
}
