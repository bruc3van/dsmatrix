/**
 * Host-side Typert Remote service (`dsmatrixWorkbench`) for `src/workbench-plugin`.
 * Proxies all enterprise control-plane queries and mutations through the parent
 * local control bridge (`DSH_PRO_CONTROL_BRIDGE_SOCKET` + `DSH_PRO_CONTROL_BRIDGE_TOKEN`)
 * so no long-term credentials enter the `dsh` host process.
 * Zero static imports of `@deepseek-ai/*`, `zod`, or `electron`.
 */

import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import {
  DEFAULT_LOCAL_GUARDRAILS,
  localGuardrailsToPolicy,
  resolveEffectivePtcNodeApiLock,
  type DesiredSecurityPolicy,
} from '@dsmatrix/security-policy'
import {
  createWorkbenchRemoteDescriptors,
  WORKBENCH_NAMESPACE,
  WORKBENCH_PACKAGE_NAME,
  WORKBENCH_SERVICE_KEY,
} from '../shared/remote-contract.ts'
import { readRecentLocalSecurityEvents } from './security/audit-log.ts'
import { readLocalSecurityGuardrails } from './security/policy-store.ts'

const PLACEHOLDER_PLUGIN_VERSIONS = new Set(['', '0.0.0', '0.1.0'])

function readVersionAt(url: URL): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(url, 'utf8')) as { version?: unknown }
    if (typeof pkg.version !== 'string') return undefined
    const trimmed = pkg.version.trim()
    return PLACEHOLDER_PLUGIN_VERSIONS.has(trimmed) ? undefined : trimmed
  } catch (_readPkgErr) {
    // Missing or unreadable package metadata falls through to the next candidate.
    return undefined
  }
}

const PLUGIN_VERSION: string = readVersionAt(new URL('../package.json', import.meta.url))
  ?? readVersionAt(new URL('../../../package.json', import.meta.url))
  ?? '0.0.0'

interface TypertHostContextLike {
  get?(name: string): unknown
  reflect?: { provide(name: string, value: unknown): () => void }
  typert?: {
    register(contribution: {
      package: string
      face: 'host'
      schemas: unknown[]
      model: { services: unknown[]; events: unknown[]; objects: unknown[] }
      invocations: ReturnType<typeof createWorkbenchRemoteDescriptors>
    }): () => void
  }
  inject?(services: readonly string[], callback: (child: TypertHostContextLike) => void | (() => void)): unknown
  effect?(fn: () => void | (() => void | Promise<void>), label?: string): () => void
}

export interface WorkbenchRpcConfig {
  enterprise?: boolean
  webManaged?: boolean
  clientHome?: string
  deny?: unknown
  security?: Record<string, unknown>
}

export function callLocalControlBridge(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  timeoutMs = 25_000,
): Promise<{ status: number; data: unknown }> {
  if (signal?.aborted === true) {
    return Promise.resolve({ status: 499, data: { ok: false, error: 'request_aborted' } })
  }
  const socketEndpoint = process.env['DSH_PRO_CONTROL_BRIDGE_SOCKET']?.trim()
  const bridgeToken = process.env['DSH_PRO_CONTROL_BRIDGE_TOKEN']?.trim()
  if (socketEndpoint === undefined || socketEndpoint === '' || bridgeToken === undefined || bridgeToken === '') {
    return Promise.resolve({ status: 503, data: { ok: false, error: 'control_bridge_unavailable' } })
  }
  const bodyText = body === undefined ? undefined : JSON.stringify(body)
  const headers: Record<string, string> = {
    authorization: `Bearer ${bridgeToken}`,
  }
  if (bodyText !== undefined) {
    headers['content-type'] = 'application/json'
    headers['content-length'] = String(Buffer.byteLength(bodyText, 'utf8'))
  }
  const isHttp = socketEndpoint.startsWith('http://') || socketEndpoint.startsWith('https://')
  const isHttps = socketEndpoint.startsWith('https://')
  return new Promise((resolveReq) => {
    let settled = false
    const finish = (out: { status: number; data: unknown }): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolveReq(out)
    }
    const reqOpts: http.RequestOptions = isHttp
      ? (() => {
          const target = new URL(path, socketEndpoint)
          return {
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port,
            path: target.pathname + target.search,
            method,
            headers,
            agent: false,
          }
        })()
      : {
          socketPath: socketEndpoint,
          path,
          method,
          headers,
          agent: false,
        }
    const MAX_BRIDGE_RESPONSE_BYTES = 16 * 1024 * 1024
    const requester = isHttps ? https.request : http.request
    const req = requester(reqOpts, (res) => {
      const chunks: Buffer[] = []
      let totalBytes = 0
      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length
        if (totalBytes > MAX_BRIDGE_RESPONSE_BYTES) {
          req.destroy()
          finish({ status: 502, data: { ok: false, error: 'bridge_response_too_large' } })
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        if (settled) return
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        let parsed: unknown = {}
        if (raw !== '') {
          try {
            parsed = JSON.parse(raw)
          } catch (_nonJson) {
            // Non-JSON bridge response falls back to raw string.
            parsed = { ok: false, error: raw }
          }
        }
        finish({ status: res.statusCode ?? 502, data: parsed })
      })
    })
    const onAbort = (): void => {
      req.destroy()
      finish({ status: 499, data: { ok: false, error: 'request_aborted' } })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      finish({ status: 504, data: { ok: false, error: 'control_bridge_timeout' } })
    })
    req.on('error', (err) => {
      finish({ status: 502, data: { ok: false, error: err.message } })
    })
    if (bodyText !== undefined) req.write(bodyText)
    req.end()
  })
}

function safeGet<T>(ctx: TypertHostContextLike, key: string): T | undefined {
  if (typeof ctx.get === 'function') return ctx.get(key) as T | undefined
  return (ctx as Record<string, unknown>)[key] as T | undefined
}

function disposeResource(resource: unknown): void {
  if (typeof resource === 'function') {
    ;(resource as () => void)()
    return
  }
  if (resource !== null && typeof resource === 'object' && 'dispose' in resource) {
    const fn = (resource as { dispose?: unknown }).dispose
    if (typeof fn === 'function') fn.call(resource)
  }
}

interface HmrServiceLike {
  runExclusive?<T>(fn: () => Promise<T>): Promise<T>
  reconcileProfile?(): Promise<unknown>
}

async function triggerHmrProfileReconcile(targetCtx: TypertHostContextLike | undefined): Promise<void> {
  if (targetCtx === undefined) return
  const hmr = safeGet<HmrServiceLike>(targetCtx, 'hmr')
  if (typeof hmr?.runExclusive !== 'function' || typeof hmr?.reconcileProfile !== 'function') return
  try {
    await hmr.runExclusive(() => hmr.reconcileProfile?.() ?? Promise.resolve())
  } catch (_hmrReconcileErr) {
    // Best-effort live reload; installed bundle state remains persisted for subsequent reloads.
  }
}

export function createWorkbenchRemoteService(
  config: WorkbenchRpcConfig,
  getCtx?: () => TypertHostContextLike | undefined,
) {
  const service: Record<string, unknown> = {
    async getStatus(signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('GET', '/status', undefined, signal)
      if (res.status >= 200 && res.status < 300) return res.data
      return {
        mode: config.enterprise === true ? 'enterprise' : 'local',
        runtimeEnvironment: config.webManaged === true ? 'web_managed' : 'web_cli',
        targetUrl: '',
        desktopVersion: PLUGIN_VERSION,
        dshVersion: null,
        canSwitch: false,
        enterprise: {
          mode: config.enterprise === true ? 'server' : 'personal',
          webManaged: config.webManaged === true,
          personalAllowed: false,
        },
      }
    },
    async getSkills(signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('GET', '/skills', undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return 'ok' in rec ? rec : { ok: true, skills: rec['skills'] ?? [] }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async setSkillSubscription(skillId: string, installed: boolean, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('PUT', `/skills/${encodeURIComponent(skillId)}/subscription`, { installed }, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return 'saved' in rec ? rec : { saved: true, skills: rec['skills'], synced: true }
      }
      return { saved: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async listSkillSubmissions(signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('GET', '/skills/submissions', undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return 'ok' in rec ? rec : { ok: true, submissions: Array.isArray(rec['submissions']) ? rec['submissions'] : [] }
      }
      return { ok: false, submissions: [], error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async submitSkill(payload: unknown, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('POST', '/skills/submissions', payload, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return 'ok' in rec ? rec : { ok: true, submissions: Array.isArray(rec['submissions']) ? rec['submissions'] : [] }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async withdrawSkillSubmission(id: string, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('DELETE', `/skills/submissions/${encodeURIComponent(id)}`, undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return 'ok' in rec ? rec : { ok: true, submissions: Array.isArray(rec['submissions']) ? rec['submissions'] : [] }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async getMcps(signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('GET', '/mcps', undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return 'ok' in rec ? rec : { ok: true, mcps: rec['mcps'] ?? [] }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async setMcpSubscription(mcpId: string, installed: boolean, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('PUT', `/mcps/${encodeURIComponent(mcpId)}/subscription`, { installed }, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return 'saved' in rec ? rec : { saved: true, mcps: rec['mcps'], synced: true }
      }
      return { saved: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async getPlugins(signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('GET', '/plugins', undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return 'ok' in rec ? rec : { ok: true, plugins: rec['plugins'] ?? [] }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async installPlugin(name: string, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('POST', '/plugins/install', { name }, signal, 210_000)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        if (rec['installed'] === true) {
          await triggerHmrProfileReconcile(getCtx?.())
        }
        return rec
      }
      return { installed: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async removePlugin(name: string, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('POST', '/plugins/remove', { name }, signal, 120_000)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        if (rec['removed'] === true) {
          await triggerHmrProfileReconcile(getCtx?.())
        }
        return rec
      }
      return { removed: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async installAllPlugins(signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('POST', '/plugins/install-all', {}, signal, 360_000)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        if (Number(rec['succeeded'] ?? 0) > 0) {
          await triggerHmrProfileReconcile(getCtx?.())
        }
        return rec
      }
      const err = String((res.data as { error?: unknown })?.error ?? 'failed')
      return { ok: false, attempted: 0, succeeded: 0, failed: 0, errors: [err] }
    },
    async getQuotas(signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('GET', '/quotas', undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return 'ok' in rec ? rec : { ok: true, ...rec }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async getAccount(signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('GET', '/account', undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return 'ok' in rec ? rec : { ok: true, account: rec }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async revokeDevice(deviceId: string, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('POST', `/devices/${encodeURIComponent(deviceId)}/revoke`, {}, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return 'ok' in rec ? rec : { ok: true, account: rec }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async changePassword(payload: unknown, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('POST', '/account/password', payload, signal)
      if (res.status >= 200 && res.status < 300) return { ok: true }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async getPreferences(signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('GET', '/preferences', undefined, signal)
      if (res.status >= 200 && res.status < 300) return { ok: true, preferences: res.data }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async updatePreferences(patch: unknown, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('PUT', '/preferences', patch, signal)
      if (res.status >= 200 && res.status < 300) return { ok: true, preferences: res.data }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async listSessions(options?: unknown, signal?: AbortSignal): Promise<unknown> {
      const optRec = options !== null && typeof options === 'object' && !Array.isArray(options)
        ? options as Record<string, unknown>
        : undefined
      const params = new URLSearchParams()
      if (typeof optRec?.['deviceId'] === 'string' && optRec['deviceId'].trim() !== '') {
        params.set('deviceId', optRec['deviceId'].trim())
      }
      if (typeof optRec?.['limit'] === 'number' && Number.isFinite(optRec['limit'])) {
        params.set('limit', String(Math.floor(optRec['limit'])))
      }
      const qs = params.toString()
      const res = await callLocalControlBridge('GET', qs !== '' ? `/sessions/index?${qs}` : '/sessions/index', undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return { ok: true, sessions: rec['sessions'] ?? [] }
      }
      return { ok: false, sessions: [], error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async enterpriseAction(action: string, signal?: AbortSignal): Promise<unknown> {
      if (config.webManaged === true && (action === 'use-personal' || action === 'sign-out' || action === 'sign-out-confirmed' || action === 'leave-organisation')) {
        return { ok: false, error: 'web_managed_locked' }
      }
      const timeoutMs = action === 'sync' ? 90_000 : 25_000
      const res = await callLocalControlBridge('POST', '/enterprise-action', { action }, signal, timeoutMs)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        if (action === 'sync' && (res.data as { ok?: unknown }).ok === true) {
          await triggerHmrProfileReconcile(getCtx?.())
        }
        return res.data
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async getSecurityState(): Promise<unknown> {
      const clientHome = config.clientHome
      const isEnterprise = config.enterprise === true
      const local = !isEnterprise && clientHome !== undefined && clientHome !== ''
        ? readLocalSecurityGuardrails(clientHome).guardrails
        : { ...DEFAULT_LOCAL_GUARDRAILS }
      const recentEvents = clientHome !== undefined && clientHome !== ''
        ? readRecentLocalSecurityEvents(clientHome, 50)
        : []
      const rawPolicy = config.security as DesiredSecurityPolicy | undefined
      const effectivePolicy = isEnterprise
        ? (rawPolicy !== undefined ? structuredClone(rawPolicy) : localGuardrailsToPolicy(DEFAULT_LOCAL_GUARDRAILS))
        : localGuardrailsToPolicy(local)
      const deniedTools = Array.isArray(config.deny)
        ? config.deny.filter((v): v is string => typeof v === 'string' && v !== '')
        : undefined
      const ptcNodeApiLock = resolveEffectivePtcNodeApiLock({
        security: effectivePolicy,
        ...(deniedTools !== undefined ? { deniedTools } : {}),
        ...(config.webManaged === true ? { webManaged: true } : {}),
      })
      const gwDlp = rawPolicy?.gatewayDlpSummary ?? null
      return {
        enterprise: isEnterprise,
        locked: isEnterprise,
        localGuardrails: local,
        effectivePolicy,
        ptcNodeApiLock,
        gatewayDlpSummary: gwDlp,
        recentEvents,
      }
    },
    async listComputerNodes(signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('GET', '/computer-nodes', undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return { ok: true, nodes: Array.isArray(rec['nodes']) ? rec['nodes'] : [] }
      }
      return { ok: false, nodes: [], error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async listSchedules(options?: unknown, signal?: AbortSignal): Promise<unknown> {
      const raw = options !== null && typeof options === 'object' ? options as Record<string, unknown> : undefined
      const params = new URLSearchParams()
      if (typeof raw?.['cursor'] === 'string' && raw['cursor'].trim() !== '') params.set('cursor', raw['cursor'].trim())
      if (typeof raw?.['sourceDeviceId'] === 'string' && raw['sourceDeviceId'].trim() !== '') params.set('sourceDeviceId', raw['sourceDeviceId'].trim())
      if (typeof raw?.['limit'] === 'number' && Number.isFinite(raw['limit'])) params.set('limit', String(Math.floor(raw['limit'])))
      const qs = params.toString()
      const res = await callLocalControlBridge('GET', qs !== '' ? `/schedules?${qs}` : '/schedules', undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return {
          ok: true,
          schedules: Array.isArray(rec['schedules']) ? rec['schedules'] : [],
          ownedServiceJobs: Array.isArray(rec['ownedServiceJobs']) ? rec['ownedServiceJobs'] : [],
          ...(typeof rec['hasMore'] === 'boolean' ? { hasMore: rec['hasMore'] } : {}),
          ...(typeof rec['nextCursor'] === 'string' || rec['nextCursor'] === null ? { nextCursor: rec['nextCursor'] } : {}),
          ...(typeof rec['totalCount'] === 'number' ? { totalCount: rec['totalCount'] } : {}),
          ...(Array.isArray(rec['sourceDevices']) ? { sourceDevices: rec['sourceDevices'] } : {}),
        }
      }
      return { ok: false, schedules: [], ownedServiceJobs: [], error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async listRuns(status?: string, options?: unknown, signal?: AbortSignal): Promise<unknown> {
      const raw = options !== null && typeof options === 'object' ? options as Record<string, unknown> : undefined
      const params = new URLSearchParams()
      if (status !== undefined && status !== '') params.set('status', status)
      if (typeof raw?.['cursor'] === 'string' && raw['cursor'].trim() !== '') params.set('cursor', raw['cursor'].trim())
      if (typeof raw?.['ownedCursor'] === 'string' && raw['ownedCursor'].trim() !== '') params.set('ownedCursor', raw['ownedCursor'].trim())
      if (typeof raw?.['limit'] === 'number' && Number.isFinite(raw['limit'])) params.set('limit', String(Math.floor(raw['limit'])))
      const qs = params.toString()
      const res = await callLocalControlBridge('GET', qs !== '' ? `/runs?${qs}` : '/runs', undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return {
          ok: true,
          runs: Array.isArray(rec['runs']) ? rec['runs'] : [],
          ownedServiceRuns: Array.isArray(rec['ownedServiceRuns']) ? rec['ownedServiceRuns'] : [],
          ...(typeof rec['hasMore'] === 'boolean' ? { hasMore: rec['hasMore'] } : {}),
          ...(typeof rec['nextCursor'] === 'string' || rec['nextCursor'] === null ? { nextCursor: rec['nextCursor'] } : {}),
          ...(typeof rec['ownedServiceHasMore'] === 'boolean' ? { ownedServiceHasMore: rec['ownedServiceHasMore'] } : {}),
          ...(typeof rec['ownedServiceNextCursor'] === 'string' || rec['ownedServiceNextCursor'] === null ? { ownedServiceNextCursor: rec['ownedServiceNextCursor'] } : {}),
        }
      }
      return { ok: false, runs: [], ownedServiceRuns: [], error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async getRunDetail(runId: string, options?: unknown, signal?: AbortSignal): Promise<unknown> {
      const raw = options !== null && typeof options === 'object' ? options as Record<string, unknown> : undefined
      const params = new URLSearchParams()
      if (raw?.['eventOrder'] === 'asc' || raw?.['eventOrder'] === 'desc') params.set('eventOrder', raw['eventOrder'])
      if (typeof raw?.['eventCursor'] === 'string' && raw['eventCursor'].trim() !== '') params.set('eventCursor', raw['eventCursor'].trim())
      if (typeof raw?.['eventLimit'] === 'number' && Number.isFinite(raw['eventLimit'])) params.set('eventLimit', String(Math.floor(raw['eventLimit'])))
      if (typeof raw?.['channel'] === 'string' && raw['channel'].trim() !== '') params.set('channel', raw['channel'].trim())
      const qs = params.toString()
      const res = await callLocalControlBridge('GET', `/runs/${encodeURIComponent(runId)}${qs !== '' ? `?${qs}` : ''}`, undefined, signal)
      if (res.status >= 200 && res.status < 300) return { ok: true, detail: res.data }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async createRun(payload: unknown, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('POST', '/runs', payload, signal)
      if (res.status >= 200 && res.status < 300) return { ok: true, run: res.data }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async cancelRun(runId: string, reason?: string, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('POST', `/runs/${encodeURIComponent(runId)}/cancel`, reason !== undefined ? { reason } : {}, signal)
      if (res.status >= 200 && res.status < 300) return { ok: true, result: res.data }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async listApprovals(status?: string, options?: unknown, signal?: AbortSignal): Promise<unknown> {
      const raw = options !== null && typeof options === 'object' ? options as Record<string, unknown> : undefined
      const params = new URLSearchParams()
      if (status !== undefined && status !== '') params.set('status', status)
      if (typeof raw?.['cursor'] === 'string' && raw['cursor'].trim() !== '') params.set('cursor', raw['cursor'].trim())
      if (typeof raw?.['limit'] === 'number' && Number.isFinite(raw['limit'])) params.set('limit', String(Math.floor(raw['limit'])))
      if (raw?.['sort'] === 'created_desc' || raw?.['sort'] === 'expires_asc') params.set('sort', raw['sort'])
      const qs = params.toString()
      const res = await callLocalControlBridge('GET', qs !== '' ? `/approvals?${qs}` : '/approvals', undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return {
          ok: true,
          approvals: Array.isArray(rec['approvals']) ? rec['approvals'] : [],
          ...(typeof rec['hasMore'] === 'boolean' ? { hasMore: rec['hasMore'] } : {}),
          ...(typeof rec['nextCursor'] === 'string' || rec['nextCursor'] === null ? { nextCursor: rec['nextCursor'] } : {}),
        }
      }
      return { ok: false, approvals: [], error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async decideApproval(id: string, payload: unknown, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('POST', `/approvals/${encodeURIComponent(id)}/decision`, payload, signal)
      if (res.status >= 200 && res.status < 300) return { ok: true, approval: res.data }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async requestVncTicket(id: string, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('POST', `/approvals/${encodeURIComponent(id)}/vnc-ticket`, {}, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return { ok: true, ticket: rec['ticket'], url: rec['url'], expiresAt: rec['expiresAt'] }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async requestArtifactDownloadTicket(id: string, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('POST', `/artifacts/${encodeURIComponent(id)}/download-ticket`, {}, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return { ok: true, ticket: rec['ticket'], url: rec['url'], expiresAt: rec['expiresAt'] }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async getApprovalScreenshot(id: string, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('GET', `/approvals/${encodeURIComponent(id)}/screenshot`, undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        const rec = res.data as Record<string, unknown>
        return { ok: true, dataUrl: typeof rec['dataUrl'] === 'string' ? rec['dataUrl'] : null }
      }
      return { ok: false, dataUrl: null, error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async getWorkspace(signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('GET', '/workspace', undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        return { ok: true, workspace: res.data }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async getPersonalIm(signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('GET', '/im/personal', undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        return { ok: true, im: res.data }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'unavailable') }
    },
    async createPersonalImBindCode(provider: string, accountId?: string, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('POST', '/im/personal/bind-code', {
        provider,
        ...(accountId !== undefined && accountId !== '' ? { accountId } : {}),
      }, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        return { ok: true, bindCode: res.data }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async startPersonalWeixinQr(signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('POST', '/im/personal/weixin/qr/start', {}, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        return { ok: true, session: res.data }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async pollPersonalWeixinQr(qrId: string, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('GET', `/im/personal/weixin/qr/poll/${encodeURIComponent(qrId)}`, undefined, signal)
      if (res.status >= 200 && res.status < 300 && res.data !== null && typeof res.data === 'object') {
        return { ok: true, result: res.data }
      }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
    async unbindPersonalImAccount(accountId: string, signal?: AbortSignal): Promise<unknown> {
      const res = await callLocalControlBridge('DELETE', `/im/personal/accounts/${encodeURIComponent(accountId)}`, undefined, signal)
      if (res.status >= 200 && res.status < 300) return { ok: true }
      return { ok: false, error: String((res.data as { error?: unknown })?.error ?? 'failed') }
    },
  }
  service['typertRemote'] = {
    service,
    serviceKey: WORKBENCH_SERVICE_KEY,
    namespace: WORKBENCH_NAMESPACE,
  }
  return service
}

export function registerWorkbenchRemoteService(ctx: TypertHostContextLike, config: WorkbenchRpcConfig): void {
  let activeCtx: TypertHostContextLike | undefined = ctx
  const service = createWorkbenchRemoteService(config, () => activeCtx)
  const register = (targetCtx: TypertHostContextLike): (() => void) => {
    activeCtx = targetCtx
    const disposers: Array<() => void> = []
    if (targetCtx.reflect?.provide !== undefined) {
      disposers.push(targetCtx.reflect.provide(WORKBENCH_SERVICE_KEY, service))
    }
    const typert = safeGet<TypertHostContextLike['typert']>(targetCtx, 'typert')
    if (typert?.register !== undefined) {
      disposers.push(typert.register({
        package: WORKBENCH_PACKAGE_NAME,
        face: 'host',
        schemas: [],
        model: { services: [], events: [], objects: [] },
        invocations: createWorkbenchRemoteDescriptors(),
      }))
    }
    return () => {
      if (activeCtx === targetCtx) activeCtx = undefined
      for (const dispose of disposers.reverse()) dispose()
    }
  }

  const mount = (): (() => void) => {
    if (typeof ctx.inject === 'function') {
      const fork = ctx.inject(['typert'], (child) => register(child))
      return () => disposeResource(fork)
    }
    return register(ctx)
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(mount, 'dsmatrix-workbench: remote rpc')
  } else {
    mount()
  }
}
