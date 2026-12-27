/**
 * Internal HTTP control server for `@dsmatrix/orchestrator`.
 * Authenticates callers via constant-time Bearer token check, enforces image
 * allowlist, resource quota ceilings, max active container concurrency, and
 * per-workspace single-flight ensure deduplication.
 */

import { timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type {
  ContainerRuntimeDriver,
  EnsureWorkspaceRequest,
  OrchestratorServerConfig,
  WorkspaceRuntimeStatus,
} from './types.ts'

const MAX_JSON_BODY_BYTES = 256 * 1024
const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,80}$/u
const VOLUME_REF_RE = /^dsm-ws-[a-z0-9][a-z0-9._-]{1,120}$/u
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/u
const TRUSTED_HOST_RE = /^[A-Za-z0-9.-]+(?::\d{1,5})?$|^\[[0-9A-Fa-f:]+\](?::\d{1,5})?$/u

function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw Object.assign(new Error('invalid_workspace_id'), { status: 400 })
  }
}

export interface OrchestratorServerHandle {
  readonly server: http.Server
  listen(): Promise<string>
  close(): Promise<void>
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function constantTimeBearer(header: string | undefined, expected: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const providedBuf = Buffer.from(header.slice(7), 'utf8')
  const expectedBuf = Buffer.from(expected, 'utf8')
  if (providedBuf.byteLength !== expectedBuf.byteLength) return false
  return timingSafeEqual(providedBuf, expectedBuf)
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > MAX_JSON_BODY_BYTES) {
        req.destroy()
        rejectBody(new Error('payload_too_large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') {
        resolveBody({})
        return
      }
      try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectBody(new Error('invalid_json'))
          return
        }
        resolveBody(parsed as Record<string, unknown>)
      } catch {
        rejectBody(new Error('invalid_json'))
      }
    })
    req.on('error', rejectBody)
  })
}

export function createOrchestratorServer(
  config: OrchestratorServerConfig,
  driver: ContainerRuntimeDriver,
): OrchestratorServerHandle {
  if (Buffer.byteLength(config.token, 'utf8') < 32) {
    throw new Error('DSMATRIX_ORCHESTRATOR_TOKEN must be at least 32 bytes')
  }
  if (config.allowedImages.length === 0) {
    throw new Error('allowedImages must contain at least one permitted workspace image')
  }
  const allowedImageSet = new Set(config.allowedImages)
  const inFlightEnsure = new Map<string, Promise<WorkspaceRuntimeStatus>>()
  const reservedWorkspaces = new Set<string>()
  let admissionChain: Promise<unknown> = Promise.resolve()
  const serializeAdmission = <T>(work: () => Promise<T>): Promise<T> => {
    const next = admissionChain.catch(() => undefined).then(work)
    admissionChain = next.then(() => undefined, () => undefined)
    return next
  }

  const validateEnsurePayload = (workspaceId: string, body: Record<string, unknown>): EnsureWorkspaceRequest => {
    if (!WORKSPACE_ID_RE.test(workspaceId)) {
      throw Object.assign(new Error('invalid_workspace_id'), { status: 400 })
    }
    const tenantId = typeof body['tenantId'] === 'string' ? body['tenantId'].trim() : ''
    const userId = typeof body['userId'] === 'string' ? body['userId'].trim() : ''
    const volumeRef = typeof body['volumeRef'] === 'string' ? body['volumeRef'].trim() : ''
    const image = typeof body['image'] === 'string' ? body['image'].trim() : ''
    const publicUrl = typeof body['publicUrl'] === 'string' ? body['publicUrl'].trim() : ''
    const trustedHost = typeof body['trustedHost'] === 'string' ? body['trustedHost'].trim().toLowerCase() : ''
    if (tenantId === '' || userId === '' || publicUrl === '' || trustedHost === '') {
      throw Object.assign(new Error('missing_required_fields'), { status: 400 })
    }
    let parsedPublicUrl: URL
    try {
      parsedPublicUrl = new URL(publicUrl)
    } catch {
      throw Object.assign(new Error('invalid_public_url'), { status: 400 })
    }
    if ((parsedPublicUrl.protocol !== 'http:' && parsedPublicUrl.protocol !== 'https:') || parsedPublicUrl.username !== '' || parsedPublicUrl.password !== '' || parsedPublicUrl.hash !== '') {
      throw Object.assign(new Error('invalid_public_url'), { status: 400 })
    }
    if (!TRUSTED_HOST_RE.test(trustedHost)) {
      throw Object.assign(new Error('invalid_trusted_host'), { status: 400 })
    }
    if (!VOLUME_REF_RE.test(volumeRef)) {
      throw Object.assign(new Error('invalid_volume_ref'), { status: 400 })
    }
    if (!allowedImageSet.has(image)) {
      throw Object.assign(new Error('image_not_allowed'), { status: 403 })
    }
    const cpus = typeof body['cpus'] === 'number' ? body['cpus'] : 2
    const memoryLimitBytes = typeof body['memoryLimitBytes'] === 'number' ? body['memoryLimitBytes'] : 2 * 1024 * 1024 * 1024
    const diskQuotaBytes = typeof body['diskQuotaBytes'] === 'number' ? body['diskQuotaBytes'] : 2 * 1024 * 1024 * 1024
    const pidsLimit = typeof body['pidsLimit'] === 'number' ? body['pidsLimit'] : 256
    if (
      !Number.isFinite(cpus) || cpus <= 0 || cpus > config.maxCpus
      || !Number.isSafeInteger(memoryLimitBytes) || memoryLimitBytes < 128 * 1024 * 1024 || memoryLimitBytes > config.maxMemoryBytes
      || !Number.isSafeInteger(diskQuotaBytes) || diskQuotaBytes < 64 * 1024 * 1024 || diskQuotaBytes > config.maxDiskQuotaBytes
      || !Number.isSafeInteger(pidsLimit) || pidsLimit < 32 || pidsLimit > config.maxPidsLimit
    ) {
      throw Object.assign(new Error('quota_exceeded'), { status: 400 })
    }
    let env: Record<string, string> | undefined
    if (body['env'] !== undefined) {
      if (body['env'] === null || typeof body['env'] !== 'object' || Array.isArray(body['env'])) {
        throw Object.assign(new Error('invalid_env'), { status: 400 })
      }
      env = {}
      const entries = Object.entries(body['env'] as Record<string, unknown>)
      if (entries.length > 64) {
        throw Object.assign(new Error('invalid_env'), { status: 400 })
      }
      for (const [k, v] of entries) {
        if (!ENV_KEY_RE.test(k) || typeof v !== 'string' || v.length > 4096) {
          throw Object.assign(new Error('invalid_env'), { status: 400 })
        }
        env[k] = v
      }
    }
    const enableVnc = body['enableVnc'] === true
    const vncPort = typeof body['vncPort'] === 'number' && Number.isSafeInteger(body['vncPort']) && body['vncPort'] >= 1024 && body['vncPort'] <= 65535
      ? body['vncPort']
      : 6080
    const shmSizeBytes = typeof body['shmSizeBytes'] === 'number' && Number.isSafeInteger(body['shmSizeBytes'])
      ? Math.max(64 * 1024 * 1024, Math.min(2 * 1024 * 1024 * 1024, body['shmSizeBytes']))
      : undefined
    return {
      tenantId,
      userId,
      workspaceId,
      volumeRef,
      image,
      cpus,
      memoryLimitBytes,
      diskQuotaBytes,
      pidsLimit,
      ...(enableVnc ? { enableVnc: true, vncPort } : {}),
      ...(shmSizeBytes !== undefined ? { shmSizeBytes } : {}),
      publicUrl,
      trustedHost,
      ...(env !== undefined ? { env } : {}),
    }
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase()
      const url = new URL(req.url ?? '/', 'http://localhost')

      if (method === 'GET' && url.pathname === '/healthz') {
        sendJson(res, 200, {
          ok: true,
          runtime: config.containerRuntime,
          execNetwork: config.execNetwork,
          ...(driver.capabilities !== undefined ? { capabilities: driver.capabilities } : {}),
        })
        return
      }

      if (!constantTimeBearer(req.headers.authorization, config.token)) {
        req.resume()
        sendJson(res, 401, { error: 'unauthorized' })
        return
      }

      if (method === 'GET' && url.pathname === '/v1/workspaces') {
        const list = await driver.list()
        sendJson(res, 200, { workspaces: list })
        return
      }

      const ensureMatch = /^\/v1\/workspaces\/([^/]+)\/ensure$/u.exec(url.pathname)
      if (method === 'POST' && ensureMatch !== null) {
        const workspaceId = safeDecodeSegment(ensureMatch[1] ?? '')
        const body = await readJsonBody(req)
        const validated = validateEnsurePayload(workspaceId, body)
        const abortController = new AbortController()
        res.once('close', () => {
          if (!res.writableEnded) abortController.abort()
        })

        let task = inFlightEnsure.get(workspaceId)
        if (task === undefined) {
          task = (async () => {
            await serializeAdmission(async () => {
              const current = await driver.status(workspaceId)
              if (current === null || current.status !== 'running') {
                const all = await driver.list()
                const activeSet = new Set<string>()
                for (const item of all) {
                  if (item.status === 'running' && item.workspaceId !== workspaceId) activeSet.add(item.workspaceId)
                }
                for (const reservedId of reservedWorkspaces) {
                  if (reservedId !== workspaceId) activeSet.add(reservedId)
                }
                if (activeSet.size >= config.maxActiveContainers) {
                  throw Object.assign(new Error('workspace_capacity_exceeded'), { status: 503 })
                }
                reservedWorkspaces.add(workspaceId)
              }
            })
            return driver.ensure(validated, abortController.signal)
          })().finally(() => {
            reservedWorkspaces.delete(workspaceId)
            if (inFlightEnsure.get(workspaceId) === task) inFlightEnsure.delete(workspaceId)
          })
          inFlightEnsure.set(workspaceId, task)
        }
        const result = await task
        sendJson(res, 200, result)
        return
      }

      const stopMatch = /^\/v1\/workspaces\/([^/]+)\/stop$/u.exec(url.pathname)
      if (method === 'POST' && stopMatch !== null) {
        const workspaceId = safeDecodeSegment(stopMatch[1] ?? '')
        if (!WORKSPACE_ID_RE.test(workspaceId)) {
          sendJson(res, 400, { error: 'invalid_workspace_id' })
          return
        }
        const stopped = await driver.stop(workspaceId)
        sendJson(res, 200, stopped)
        return
      }

      const statusMatch = /^\/v1\/workspaces\/([^/]+)\/status$/u.exec(url.pathname)
      if (method === 'GET' && statusMatch !== null) {
        const workspaceId = safeDecodeSegment(statusMatch[1] ?? '')
        if (!WORKSPACE_ID_RE.test(workspaceId)) {
          sendJson(res, 400, { error: 'invalid_workspace_id' })
          return
        }
        const status = await driver.status(workspaceId)
        if (status === null) {
          sendJson(res, 404, { error: 'not_found' })
          return
        }
        sendJson(res, 200, status)
        return
      }

      const deleteMatch = /^\/v1\/workspaces\/([^/]+)$/u.exec(url.pathname)
      if (method === 'DELETE' && deleteMatch !== null) {
        const workspaceId = safeDecodeSegment(deleteMatch[1] ?? '')
        if (!WORKSPACE_ID_RE.test(workspaceId)) {
          sendJson(res, 400, { error: 'invalid_workspace_id' })
          return
        }
        const removeVolume = url.searchParams.get('removeVolume') === '1'
        const volumeRef = url.searchParams.get('volumeRef') ?? undefined
        await driver.remove(workspaceId, { removeVolume, ...(volumeRef !== undefined ? { volumeRef } : {}) })
        sendJson(res, 200, { ok: true })
        return
      }

      req.resume()
      sendJson(res, 404, { error: 'not_found' })
    })().catch((err: unknown) => {
      const status = typeof (err as { status?: unknown })?.status === 'number'
        ? (err as { status: number }).status
        : (err instanceof Error && err.message === 'payload_too_large' ? 413 : err instanceof Error && err.message === 'invalid_json' ? 400 : 500)
      const message = err instanceof Error ? err.message : String(err)
      if (!res.headersSent) {
        sendJson(res, status, { error: message })
      } else {
        res.end()
      }
    })
  })

  return {
    server,
    listen: () => new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(config.port, config.host, () => {
        const addr = server.address()
        if (addr === null || typeof addr === 'string') {
          rejectListen(new Error('unexpected orchestrator listen address'))
          return
        }
        const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host
        resolveListen(`http://${host}:${String(addr.port)}`)
      })
    }),
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose())
        server.closeIdleConnections?.()
      })
    },
  }
}
