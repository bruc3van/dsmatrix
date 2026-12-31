import type { EnsureWorkspaceRequest, OrchestratorDriverCapabilities, WorkspaceRuntimeStatus, WorkspaceTierSpec, WorkspaceVolumeInfo } from './types.ts'

export type { EnsureWorkspaceRequest, OrchestratorDriverCapabilities, WorkspaceRuntimeStatus, WorkspaceTierSpec, WorkspaceVolumeInfo }

export interface OrchestratorClientOptions {
  baseUrl: string
  token: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  ensureTimeoutMs?: number
}

export class OrchestratorError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message?: string) {
    super(message ?? code)
    this.status = status
    this.code = code
  }
}

export interface OrchestratorHealthInfo {
  ok: boolean
  runtime?: string
  execNetwork?: string
  capabilities?: OrchestratorDriverCapabilities
}

export interface OrchestratorClient {
  ensure(req: EnsureWorkspaceRequest): Promise<WorkspaceRuntimeStatus>
  stop(workspaceId: string): Promise<WorkspaceRuntimeStatus>
  remove(workspaceId: string, options?: { removeVolume?: boolean; volumeRef?: string }): Promise<void>
  status(workspaceId: string): Promise<WorkspaceRuntimeStatus | null>
  list(): Promise<WorkspaceRuntimeStatus[]>
  listVolumes?(): Promise<WorkspaceVolumeInfo[]>
  removeVolume?(volumeRef: string, options?: { workspaceId?: string; tenantId?: string }): Promise<void>
  health?(): Promise<OrchestratorHealthInfo | null>
}

export function createOrchestratorClient(options: OrchestratorClientOptions): OrchestratorClient {
  const baseUrl = options.baseUrl.replace(/\/+$/u, '')
  const doFetch = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 30_000
  const stopRemoveTimeoutMs = options.timeoutMs ?? 45_000
  const ensureTimeoutMs = options.ensureTimeoutMs ?? options.timeoutMs ?? 150_000

  const callJson = async <T>(
    method: string,
    path: string,
    body?: unknown,
    reqTimeoutMs = timeoutMs,
    allowNotFound?: (parsed: Record<string, unknown>, contentType: string, headers: Headers) => boolean,
  ): Promise<{ status: number; data: T }> => {
    const res = await doFetch(baseUrl + path, {
      method,
      headers: {
        authorization: `Bearer ${options.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(reqTimeoutMs),
    })
    const text = await res.text()
    const contentType = res.headers.get('content-type') ?? ''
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
    if (res.status === 404 && allowNotFound !== undefined && allowNotFound(parsed, contentType, res.headers)) {
      return { status: 404, data: parsed as T }
    }
    if (!res.ok) {
      const code = typeof parsed['error'] === 'string' ? parsed['error'] : `http_${String(res.status)}`
      throw new OrchestratorError(res.status, code, `Orchestrator ${method} ${path} failed (${String(res.status)}): ${code}`)
    }
    return { status: res.status, data: parsed as T }
  }

  return {
    async ensure(req: EnsureWorkspaceRequest): Promise<WorkspaceRuntimeStatus> {
      const { data } = await callJson<WorkspaceRuntimeStatus>(
        'POST',
        `/v1/workspaces/${encodeURIComponent(req.workspaceId)}/ensure`,
        req,
        ensureTimeoutMs,
      )
      return data
    },
    async stop(workspaceId: string): Promise<WorkspaceRuntimeStatus> {
      const { data } = await callJson<WorkspaceRuntimeStatus>(
        'POST',
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/stop`,
        undefined,
        stopRemoveTimeoutMs,
      )
      return data
    },
    async remove(workspaceId: string, opts?: { removeVolume?: boolean; volumeRef?: string }): Promise<void> {
      const params = new URLSearchParams()
      if (opts?.removeVolume === true) params.set('removeVolume', '1')
      if (opts?.volumeRef !== undefined) params.set('volumeRef', opts.volumeRef)
      const qs = params.toString()
      await callJson('DELETE', `/v1/workspaces/${encodeURIComponent(workspaceId)}${qs !== '' ? '?' + qs : ''}`, undefined, stopRemoveTimeoutMs)
    },
    async status(workspaceId: string): Promise<WorkspaceRuntimeStatus | null> {
      const res = await callJson<WorkspaceRuntimeStatus>(
        'GET',
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/status`,
        undefined,
        timeoutMs,
        (parsed, contentType, headers) =>
          contentType.toLowerCase().includes('application/json')
          && (parsed['error'] === 'workspace_not_found'
            || (parsed['error'] === 'not_found' && headers.get('x-dsmatrix-orchestrator') === '1')),
      )
      if (res.status === 404) return null
      return res.data
    },
    async list(): Promise<WorkspaceRuntimeStatus[]> {
      const { data } = await callJson<{ workspaces?: WorkspaceRuntimeStatus[] }>('GET', '/v1/workspaces')
      return Array.isArray(data.workspaces) ? data.workspaces : []
    },
    async listVolumes(): Promise<WorkspaceVolumeInfo[]> {
      const res = await callJson<{ volumes?: WorkspaceVolumeInfo[] }>('GET', '/v1/volumes')
      return Array.isArray(res.data.volumes) ? res.data.volumes : []
    },
    async removeVolume(volumeRef: string, opts?: { workspaceId?: string; tenantId?: string }): Promise<void> {
      const params = new URLSearchParams()
      if (opts?.workspaceId !== undefined) params.set('workspaceId', opts.workspaceId)
      if (opts?.tenantId !== undefined) params.set('tenantId', opts.tenantId)
      const qs = params.toString()
      await callJson('DELETE', `/v1/volumes/${encodeURIComponent(volumeRef)}${qs !== '' ? '?' + qs : ''}`, undefined, stopRemoveTimeoutMs)
    },
    async health(): Promise<OrchestratorHealthInfo | null> {
      try {
        const res = await callJson<OrchestratorHealthInfo>('GET', '/healthz', undefined, Math.min(3_000, timeoutMs))
        if (res.status !== 200 || res.data?.ok !== true) return null
        return res.data
      } catch (_healthErr) {
        // Health probe is best-effort metadata for console display.
        return null
      }
    },
  }
}
