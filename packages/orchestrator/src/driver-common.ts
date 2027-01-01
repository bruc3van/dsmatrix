/**
 * Shared constants, validation patterns, spec hashing, and HTTP readiness probe
 * reused by both `docker-driver.ts` and `kubernetes-driver.ts`.
 */

import { createHash } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import type { ContainerRuntimeName, EnsureWorkspaceRequest } from './types.ts'

export const ALLOWED_RUNTIMES = new Set<ContainerRuntimeName>(['runc', 'runsc'])
export const RUNTIME_CLASS_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u

export function validateRuntimeClass(
  runtimeClass: string | undefined,
  allowed: ReadonlySet<string>,
): string | undefined {
  if (runtimeClass === undefined) return undefined
  const trimmed = runtimeClass.trim()
  if (trimmed === '' || !RUNTIME_CLASS_RE.test(trimmed) || !allowed.has(trimmed)) {
    throw Object.assign(new Error('runtime_class_not_allowed'), { status: 403 })
  }
  return trimmed
}

export const ALLOWED_ENV_KEYS = new Set([
  'DSMATRIX_SERVER_URL',
  'DSMATRIX_TENANT_ID',
  'DSMATRIX_USER_ID',
  'DSMATRIX_WORKSPACE_ID',
  'DSMATRIX_WEB_TICKET_SECRET',
  'DSMATRIX_WEB_STATE_KEY',
  'DSMATRIX_DEVICE_ID',
  'DSMATRIX_WEB_BOOTSTRAP_TOKEN',
  'DSMATRIX_PERSONAL_SCHEDULE_ENABLED',
  'DSMATRIX_VIRTUAL_DESKTOP',
  'DSMATRIX_VNC_PORT',
  'DSMATRIX_CUA_MODE',
])

export const VOLUME_REF_RE = /^(?:dsmatrix-workspace|dsm-ws)-[a-z0-9][a-z0-9._-]{1,120}$/u
export const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,80}$/u
const VOLUME_REF_SUFFIX_RE = /^[a-z0-9][a-z0-9._-]{1,120}$/u

export function stripWorkspaceIdPrefix(workspaceId: string): string {
  const stripped = workspaceId.replace(/^ws[_-]/iu, '')
  return stripped !== '' ? stripped : workspaceId
}

export function defaultWorkspaceVolumeRef(workspaceId: string): string {
  const shortId = stripWorkspaceIdPrefix(workspaceId).toLowerCase().replace(/[^a-z0-9._-]/gu, '-')
  if (VOLUME_REF_SUFFIX_RE.test(shortId)) {
    return `dsmatrix-workspace-${shortId}`
  }
  const fallback = workspaceId.toLowerCase().replace(/[^a-z0-9._-]/gu, '-')
  return `dsmatrix-workspace-${fallback}`
}

export function computeSpecHash(
  req: EnsureWorkspaceRequest,
  runtime: ContainerRuntimeName,
  isolationTarget: string,
  extra?: Record<string, unknown>,
  effectiveRuntimeClass?: string,
): string {
  const sortedEnv = Object.entries(req.env ?? {})
    .filter(([k]) => ALLOWED_ENV_KEYS.has(k) && k !== 'DSMATRIX_WEB_BOOTSTRAP_TOKEN')
    .sort(([a], [b]) => a.localeCompare(b))
  const normalizedRuntimeClass = effectiveRuntimeClass !== undefined
    ? effectiveRuntimeClass
    : (req.runtimeClass?.trim() || runtime)
  return createHash('sha256').update(JSON.stringify({
    image: req.image,
    runtime,
    runtimeClass: normalizedRuntimeClass,
    isolationTarget,
    cpus: req.cpus,
    memoryLimitBytes: req.memoryLimitBytes,
    pidsLimit: req.pidsLimit,
    enableVnc: req.enableVnc === true,
    vncPort: req.enableVnc === true ? (req.vncPort ?? 6080) : null,
    shmSizeBytes: req.enableVnc === true ? (req.shmSizeBytes ?? 512 * 1024 * 1024) : null,
    volumeRef: req.volumeRef,
    publicUrl: req.publicUrl,
    trustedHost: req.trustedHost,
    env: sortedEnv,
    ...(extra !== undefined ? { extra } : {}),
  })).digest('hex').slice(0, 24)
}

export function buildAllowlistedEnvList(
  env: Record<string, string> | undefined,
  excludeKeys?: ReadonlySet<string>,
): Array<[string, string]> {
  const out: Array<[string, string]> = []
  for (const [k, v] of Object.entries(env ?? {})) {
    if (!ALLOWED_ENV_KEYS.has(k)) {
      throw new Error(`Disallowed environment variable for workspace container: ${k}`)
    }
    if (v.includes('\0')) {
      throw new Error(`Invalid NUL byte in environment variable: ${k}`)
    }
    if (excludeKeys?.has(k) === true) continue
    out.push([k, v])
  }
  return out
}

export function isWorkspaceReadyProbeStatus(status: number): boolean {
  return status === 401 || (status >= 200 && status < 400)
}

export function probeWorkspaceHttpOnce(
  endpoint: string,
  healthCheckPath: string,
  options?: { trustedHost?: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<{ ready: boolean; status: number }> {
  const signal = options?.signal
  if (signal?.aborted === true) {
    return Promise.reject(new Error('workspace readiness probe aborted'))
  }
  const target = new URL(healthCheckPath, endpoint)
  const transport = target.protocol === 'https:' ? https : http
  const trustedHost = options?.trustedHost?.trim()
  const timeoutMs = options?.timeoutMs ?? 2_000
  return new Promise((resolveProbe, rejectProbe) => {
    let settled = false
    let onAbort: (() => void) | undefined
    const cleanup = (): void => {
      if (onAbort !== undefined) {
        signal?.removeEventListener('abort', onAbort)
        onAbort = undefined
      }
    }
    const finishResolve = (val: { ready: boolean; status: number }): void => {
      if (settled) return
      settled = true
      cleanup()
      resolveProbe(val)
    }
    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      rejectProbe(err)
    }
    // Use node:http(s) rather than fetch so the Host header can carry req.trustedHost;
    // Fetch treats Host as a forbidden header and would send returnHost (e.g. host.docker.internal),
    // which upstream dsh web's DNS-rebinding fence rejects with 403.
    const req = transport.request({
      protocol: target.protocol,
      hostname: target.hostname.replace(/^\[|\]$/gu, ''),
      port: target.port,
      path: target.pathname + target.search,
      method: 'GET',
      agent: false,
      ...(trustedHost !== undefined && trustedHost !== '' ? { headers: { host: trustedHost } } : {}),
    }, (res) => {
      const status = res.statusCode ?? 0
      res.once('error', () => undefined)
      res.destroy()
      finishResolve({ ready: isWorkspaceReadyProbeStatus(status), status })
    })
    if (signal !== undefined) {
      onAbort = (): void => {
        const err = new Error('workspace readiness probe aborted')
        req.destroy(err)
        finishReject(err)
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    req.setTimeout(timeoutMs, () => {
      const err = new Error(`probe timeout after ${String(timeoutMs)}ms`)
      req.destroy(err)
      finishReject(err)
    })
    req.on('error', (err) => finishReject(err))
    req.end()
  })
}

export async function waitForEndpointReady(
  internalEndpoint: string,
  healthCheckPath: string,
  readyTimeoutMs: number,
  probeReady?: (endpoint: string, signal?: AbortSignal) => Promise<boolean>,
  signal?: AbortSignal,
  trustedHost?: string,
): Promise<void> {
  const deadline = Date.now() + readyTimeoutMs
  let lastProbe: string | undefined
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('workspace_ensure_aborted')
    const reqSignal = signal !== undefined
      ? AbortSignal.any([signal, AbortSignal.timeout(2_000)])
      : AbortSignal.timeout(2_000)
    let ok = false
    if (probeReady !== undefined) {
      ok = await probeReady(internalEndpoint, reqSignal)
    } else {
      try {
        const probe = await probeWorkspaceHttpOnce(internalEndpoint, healthCheckPath, {
          ...(trustedHost !== undefined ? { trustedHost } : {}),
          signal: reqSignal,
        })
        ok = probe.ready
        if (!ok) lastProbe = `HTTP ${String(probe.status)}`
      } catch (probeErr) {
        if (signal?.aborted === true) throw new Error('workspace_ensure_aborted')
        lastProbe = probeErr instanceof Error ? probeErr.message : String(probeErr)
      }
    }
    if (ok) return
    await new Promise((r) => setTimeout(r, 250))
  }
  const suffix = lastProbe !== undefined ? ` (${lastProbe})` : ''
  throw new Error(`workspace_ready_timeout:${internalEndpoint}${suffix}`)
}

export function isOwnedLegacyContainer(labels: Record<string, unknown>, workspaceId: string, tenantId: string): boolean {
  const legacyTenant = typeof labels['dsmatrix.tenant_id'] === 'string' && labels['dsmatrix.tenant_id'] !== '' ? labels['dsmatrix.tenant_id'] : undefined
  return labels['dsmatrix.managed'] === '1' && labels['dsmatrix.workspace_id'] === workspaceId && (legacyTenant === undefined || legacyTenant === tenantId)
}

export function isOwnedDockerVolume(volumeRef: string, labels: Record<string, unknown>, workspaceId: string): boolean {
  const managedOk = volumeRef.startsWith('dsm-ws-') ? (labels['dsmatrix.managed'] === undefined || labels['dsmatrix.managed'] === '1') : labels['dsmatrix.managed'] === '1'
  return managedOk && labels['dsmatrix.workspace_id'] === workspaceId
}
