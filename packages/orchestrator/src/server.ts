/**
 * Internal HTTP control server for `@dsmatrix/orchestrator`.
 * Authenticates callers via constant-time Bearer token check, enforces image
 * allowlist, resource quota ceilings, max active container concurrency, and
 * per-workspace single-flight ensure deduplication.
 */

import { timingSafeEqual } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { RUNTIME_CLASS_RE, VOLUME_REF_RE, WORKSPACE_ID_RE } from './driver-common.ts'
import type {
  ContainerRuntimeDriver,
  EnsureWorkspaceRequest,
  OrchestratorServerConfig,
  WorkspaceRuntimeStatus,
} from './types.ts'

const MAX_JSON_BODY_BYTES = 256 * 1024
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

function sendJson(res: ServerResponse, status: number, payload: unknown, closeConnection = false): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
    'x-dsmatrix-orchestrator': '1',
    ...(closeConnection ? { connection: 'close' } : {}),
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
    let settled = false
    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      rejectBody(err)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      total += chunk.byteLength
      if (total > MAX_JSON_BODY_BYTES) {
        req.pause()
        finishReject(new Error('payload_too_large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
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
    req.once('close', () => {
      if (!settled && !req.complete) {
        finishReject(new Error('client_closed'))
      }
    })
    req.on('error', (err) => finishReject(err))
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
  const allowedRuntimeClassSet = config.allowedRuntimeClasses !== undefined
    ? new Set(config.allowedRuntimeClasses.map((s) => s.trim()).filter(Boolean))
    : undefined
  interface InFlightEnsureEntry {
    readonly specKey: string
    readonly promise: Promise<WorkspaceRuntimeStatus>
    readonly abortController: AbortController
    waiters: number
  }
  const inFlightEnsure = new Map<string, InFlightEnsureEntry>()
  const workspaceOps = new Map<string, Promise<unknown>>()
  const reservedWorkspaces = new Set<string>()
  let closing = false
  const enqueueWorkspaceOp = <T>(workspaceId: string, work: () => Promise<T>): Promise<T> => {
    const prev = workspaceOps.get(workspaceId) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(work)
    const tracked = next.then(() => undefined, () => undefined)
    workspaceOps.set(workspaceId, tracked)
    void tracked.finally(() => {
      if (workspaceOps.get(workspaceId) === tracked) workspaceOps.delete(workspaceId)
    })
    return next
  }
  const buildEnsureSpecKey = (req: EnsureWorkspaceRequest): string => JSON.stringify({
    image: req.image,
    cpus: req.cpus,
    memoryLimitBytes: req.memoryLimitBytes,
    diskQuotaBytes: req.diskQuotaBytes,
    pidsLimit: req.pidsLimit,
    enableVnc: req.enableVnc === true,
    vncPort: req.enableVnc === true ? (req.vncPort ?? 6080) : null,
    shmSizeBytes: req.shmSizeBytes ?? null,
    runtimeClass: req.runtimeClass ?? config.containerRuntime,
    volumeRef: req.volumeRef,
    publicUrl: req.publicUrl,
    trustedHost: req.trustedHost,
    env: Object.entries(req.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  })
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
    let runtimeClass: string | undefined
    if (body['runtimeClass'] !== undefined) {
      if (typeof body['runtimeClass'] !== 'string') {
        throw Object.assign(new Error('runtime_class_not_allowed'), { status: 403 })
      }
      const trimmedRuntimeClass = body['runtimeClass'].trim()
      if (!RUNTIME_CLASS_RE.test(trimmedRuntimeClass)) {
        throw Object.assign(new Error('runtime_class_not_allowed'), { status: 403 })
      }
      if (allowedRuntimeClassSet !== undefined && !allowedRuntimeClassSet.has(trimmedRuntimeClass)) {
        throw Object.assign(new Error('runtime_class_not_allowed'), { status: 403 })
      }
      runtimeClass = trimmedRuntimeClass
    }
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
      ...(runtimeClass !== undefined ? { runtimeClass } : {}),
      publicUrl,
      trustedHost,
      ...(env !== undefined ? { env } : {}),
    }
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      if (closing) {
        req.resume()
        sendJson(res, 503, { error: 'service_closing' }, true)
        return
      }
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

      if (method === 'GET' && url.pathname === '/v1/volumes') {
        const volumes = driver.listVolumes !== undefined ? await driver.listVolumes() : []
        sendJson(res, 200, { volumes })
        return
      }

      const deleteVolumeMatch = /^\/v1\/volumes\/([^/]+)$/u.exec(url.pathname)
      if (method === 'DELETE' && deleteVolumeMatch !== null) {
        const volumeRef = safeDecodeSegment(deleteVolumeMatch[1] ?? '')
        if (!VOLUME_REF_RE.test(volumeRef)) {
          sendJson(res, 400, { error: 'invalid_volume_ref' })
          return
        }
        const expectedWsId = url.searchParams.get('workspaceId') ?? undefined
        if (expectedWsId !== undefined && !WORKSPACE_ID_RE.test(expectedWsId)) {
          sendJson(res, 400, { error: 'invalid_workspace_id' })
          return
        }
        const rawTenantId = url.searchParams.get('tenantId')
        const expectedTenantId = rawTenantId !== null ? rawTenantId.trim() : undefined
        if (expectedTenantId !== undefined && (expectedTenantId === '' || expectedTenantId.length > 128)) {
          sendJson(res, 400, { error: 'invalid_tenant_id' })
          return
        }
        if (driver.removeVolume === undefined) {
          sendJson(res, 501, { error: 'not_supported' })
          return
        }
        if (expectedWsId !== undefined) {
          await enqueueWorkspaceOp(expectedWsId, async () => {
            await driver.removeVolume?.(volumeRef, expectedWsId, expectedTenantId)
          })
        } else {
          await driver.removeVolume(volumeRef, undefined, expectedTenantId)
        }
        sendJson(res, 200, { ok: true })
        return
      }

      const ensureMatch = /^\/v1\/workspaces\/([^/]+)\/ensure$/u.exec(url.pathname)
      if (method === 'POST' && ensureMatch !== null) {
        const workspaceId = safeDecodeSegment(ensureMatch[1] ?? '')
        const body = await readJsonBody(req)
        const validated = validateEnsurePayload(workspaceId, body)
        const specKey = buildEnsureSpecKey(validated)

        // Wait if an in-flight ensure for a DIFFERENT spec or an already-aborted ensure or a stop/remove op is running.
        while (true) {
          if (closing) {
            if (!res.headersSent && !res.destroyed) {
              sendJson(res, 503, { error: 'service_closing' }, true)
            }
            return
          }
          if (res.destroyed || res.closed) return
          const existing = inFlightEnsure.get(workspaceId)
          if (existing !== undefined) {
            if (existing.specKey === specKey && !existing.abortController.signal.aborted) break
            await existing.promise.catch(() => undefined)
            continue
          }
          const pendingOp = workspaceOps.get(workspaceId)
          if (pendingOp === undefined) break
          await pendingOp.catch(() => undefined)
        }

        if (closing) {
          if (!res.headersSent && !res.destroyed) {
            sendJson(res, 503, { error: 'service_closing' }, true)
          }
          return
        }
        if (res.destroyed || res.closed) return

        let entry = inFlightEnsure.get(workspaceId)
        if (entry === undefined || entry.specKey !== specKey || entry.abortController.signal.aborted) {
          const abortController = new AbortController()
          const createdEntry: InFlightEnsureEntry = {
            specKey,
            abortController,
            waiters: 0,
            promise: enqueueWorkspaceOp(workspaceId, async () => {
              try {
                await serializeAdmission(async () => {
                  if (abortController.signal.aborted) {
                    throw new Error('workspace_ensure_aborted')
                  }
                  const current = await driver.status(workspaceId)
                  if (current === null || (current.status !== 'running' && current.status !== 'starting')) {
                    const all = await driver.list()
                    const activeSet = new Set<string>()
                    for (const item of all) {
                      if ((item.status === 'running' || item.status === 'starting') && item.workspaceId !== workspaceId) {
                        activeSet.add(item.workspaceId)
                      }
                    }
                    for (const reservedId of reservedWorkspaces) {
                      if (reservedId !== workspaceId) activeSet.add(reservedId)
                    }
                    if (activeSet.size >= config.maxActiveContainers) {
                      throw Object.assign(new Error('workspace_capacity_exceeded'), { status: 503 })
                    }
                  }
                  // Always reserve the workspace slot even for in-place replacement of a running container,
                  // preventing another wake from stealing the slot during stop-old / start-new gap.
                  reservedWorkspaces.add(workspaceId)
                })
                return await driver.ensure(validated, abortController.signal)
              } finally {
                reservedWorkspaces.delete(workspaceId)
                if (inFlightEnsure.get(workspaceId) === createdEntry) inFlightEnsure.delete(workspaceId)
              }
            }),
          }
          inFlightEnsure.set(workspaceId, createdEntry)
          entry = createdEntry
        }

        const activeEntry = entry
        activeEntry.waiters += 1
        let waiterReleased = false
        const releaseWaiter = (clientClosedEarly: boolean): void => {
          if (waiterReleased) return
          waiterReleased = true
          activeEntry.waiters = Math.max(0, activeEntry.waiters - 1)
          if (clientClosedEarly && activeEntry.waiters === 0) {
            activeEntry.abortController.abort()
          }
        }
        if (res.destroyed || res.closed) {
          releaseWaiter(true)
          return
        }
        const onResClose = (): void => {
          if (!res.writableEnded) releaseWaiter(true)
        }
        res.once('close', onResClose)
        try {
          const result = await activeEntry.promise
          res.removeListener('close', onResClose)
          releaseWaiter(false)
          if (!res.destroyed && !res.writableEnded) {
            sendJson(res, 200, result)
          }
        } catch (err) {
          res.removeListener('close', onResClose)
          releaseWaiter(false)
          throw err
        }
        return
      }

      const stopMatch = /^\/v1\/workspaces\/([^/]+)\/stop$/u.exec(url.pathname)
      if (method === 'POST' && stopMatch !== null) {
        const workspaceId = safeDecodeSegment(stopMatch[1] ?? '')
        if (!WORKSPACE_ID_RE.test(workspaceId)) {
          sendJson(res, 400, { error: 'invalid_workspace_id' })
          return
        }
        inFlightEnsure.get(workspaceId)?.abortController.abort()
        const stopped = await enqueueWorkspaceOp(workspaceId, () => driver.stop(workspaceId))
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
          sendJson(res, 404, { error: 'workspace_not_found' })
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
        if (volumeRef !== undefined && !VOLUME_REF_RE.test(volumeRef)) {
          sendJson(res, 400, { error: 'invalid_volume_ref' })
          return
        }
        inFlightEnsure.get(workspaceId)?.abortController.abort()
        await enqueueWorkspaceOp(workspaceId, () => driver.remove(workspaceId, { removeVolume, ...(volumeRef !== undefined ? { volumeRef } : {}) }))
        sendJson(res, 200, { ok: true })
        return
      }

      req.resume()
      sendJson(res, 404, { error: 'route_not_found' })
    })().catch((err: unknown) => {
      const status = typeof (err as { status?: unknown })?.status === 'number'
        ? (err as { status: number }).status
        : (err instanceof Error && err.message === 'payload_too_large' ? 413 : err instanceof Error && err.message === 'invalid_json' ? 400 : 500)
      const message = err instanceof Error ? err.message : String(err)
      if (!res.headersSent) {
        sendJson(res, status, { error: message }, status === 413)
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
      closing = true
      const serverClosed = server.listening
        ? new Promise<void>((resolveClose) => {
            server.close(() => resolveClose())
            server.closeIdleConnections?.()
          })
        : Promise.resolve()
      for (const entry of inFlightEnsure.values()) {
        entry.abortController.abort()
      }
      let drainTimedOut = false
      if (workspaceOps.size > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const drained = await Promise.race([
          Promise.allSettled([...workspaceOps.values()]).then(() => true),
          new Promise<boolean>((resolveWait) => {
            timer = setTimeout(() => resolveWait(false), 5_000)
            timer.unref()
          }),
        ])
        if (timer !== undefined) clearTimeout(timer)
        drainTimedOut = !drained
      }
      if (drainTimedOut || workspaceOps.size > 0) {
        server.closeAllConnections?.()
      } else {
        server.closeIdleConnections?.()
      }
      let forceCloseTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          serverClosed,
          new Promise<void>((resolveGrace) => {
            forceCloseTimer = setTimeout(() => {
              server.closeAllConnections?.()
              resolveGrace()
            }, 500)
            forceCloseTimer.unref()
          }),
        ])
        await serverClosed
      } finally {
        if (forceCloseTimer !== undefined) clearTimeout(forceCloseTimer)
      }
    },
  }
}
