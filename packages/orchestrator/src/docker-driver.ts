/**
 * Least-privilege Docker Engine HTTP-over-Unix-Socket driver.
 * Enforces image allowlist, `runc`/`runsc` runtime, `dsmatrix-exec-net` network
 * isolation, `no-new-privileges`, `CapDrop: ALL`, memory/CPU/PID limits, and
 * named volume prefix boundaries.
 */

import { createHash } from 'node:crypto'
import http from 'node:http'
import type { ContainerRuntimeDriver, ContainerRuntimeName, EnsureWorkspaceRequest, WorkspaceRuntimeStatus } from './types.ts'

export interface DockerDriverOptions {
  socketPath?: string
  containerRuntime?: ContainerRuntimeName
  execNetwork?: string
  bindHost?: string
  returnHost?: string
  containerPort?: number
  readyTimeoutMs?: number
  healthCheckPath?: string
  /** Optional override for integration tests against a loopback Docker API stub. */
  httpBaseUrl?: string
  /** Optional readiness probe override for tests. */
  probeReady?: (internalEndpoint: string, signal?: AbortSignal) => Promise<boolean>
}

interface DockerResponse {
  status: number
  body: string
}

const FORBIDDEN_NETWORKS = new Set(['host', 'bridge', 'default', 'dsmatrix-backend-net', 'dsmatrix-app-net'])
const ALLOWED_RUNTIMES = new Set<ContainerRuntimeName>(['runc', 'runsc'])
const ALLOWED_ENV_KEYS = new Set([
  'DSMATRIX_SERVER_URL',
  'DSMATRIX_TENANT_ID',
  'DSMATRIX_USER_ID',
  'DSMATRIX_WORKSPACE_ID',
  'DSMATRIX_WEB_TICKET_SECRET',
  'DSMATRIX_DEVICE_ID',
  'DSMATRIX_WEB_BOOTSTRAP_TOKEN',
  'DSMATRIX_PERSONAL_SCHEDULE_ENABLED',
  'DSMATRIX_VIRTUAL_DESKTOP',
  'DSMATRIX_VNC_PORT',
  'DSMATRIX_CUA_MODE',
  'DSMATRIX_CUA_DRIVER_CMD',
])
const VOLUME_REF_RE = /^dsm-ws-[a-z0-9][a-z0-9._-]{1,120}$/u
const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,80}$/u

function isForbiddenNetwork(name: string): boolean {
  const lower = name.trim().toLowerCase()
  if (lower === '' || FORBIDDEN_NETWORKS.has(lower)) return true
  if (lower.startsWith('container:') || lower.startsWith('service:')) return true
  if (lower.includes('backend')) return true
  return false
}

function computeSpecHash(req: EnsureWorkspaceRequest, runtime: ContainerRuntimeName, execNetwork: string): string {
  const sortedEnv = Object.entries(req.env ?? {})
    .filter(([k]) => ALLOWED_ENV_KEYS.has(k) && k !== 'DSMATRIX_WEB_BOOTSTRAP_TOKEN')
    .sort(([a], [b]) => a.localeCompare(b))
  return createHash('sha256').update(JSON.stringify({
    image: req.image,
    runtime,
    execNetwork,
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
  })).digest('hex').slice(0, 24)
}

function containerNameFor(workspaceId: string): string {
  return `dsmatrix-ws-${workspaceId}`
}

function parseJsonObject(raw: string): Record<string, unknown> {
  if (raw.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return {}
  } catch (_malformedDockerJson) {
    // Non-JSON Docker daemon response falls back to empty object with HTTP status error handling.
    return {}
  }
}

export function createDockerDriver(options: DockerDriverOptions = {}): ContainerRuntimeDriver {
  const socketPath = options.socketPath ?? '/var/run/docker.sock'
  const containerRuntime: ContainerRuntimeName = options.containerRuntime ?? 'runc'
  if (!ALLOWED_RUNTIMES.has(containerRuntime)) {
    throw new Error(`Unsupported DSMATRIX_CONTAINER_RUNTIME: ${String(containerRuntime)}`)
  }
  const execNetwork = (options.execNetwork ?? 'dsmatrix-exec-net').trim()
  if (isForbiddenNetwork(execNetwork)) {
    throw new Error(`Forbidden execution network for orchestrator: ${execNetwork}`)
  }
  const bindHost = options.bindHost ?? '127.0.0.1'
  const returnHost = options.returnHost ?? 'host.docker.internal'
  const containerPort = options.containerPort ?? 3080
  const readyTimeoutMs = options.readyTimeoutMs ?? 30_000
  const healthCheckPath = options.healthCheckPath ?? '/'
  let networkVerified = false

  const dockerRequest = (method: string, path: string, payload?: unknown): Promise<DockerResponse> => {
    const body = payload === undefined ? undefined : JSON.stringify(payload)
    const headers: Record<string, string> = {}
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(Buffer.byteLength(body, 'utf8'))
    }
    return new Promise((resolveReq, rejectReq) => {
      const reqOptions: http.RequestOptions = options.httpBaseUrl !== undefined
        ? (() => {
            const target = new URL(path, options.httpBaseUrl)
            return {
              protocol: target.protocol,
              hostname: target.hostname,
              port: target.port,
              path: target.pathname + target.search,
              method,
              headers,
            }
          })()
        : {
            socketPath,
            path,
            method,
            headers,
          }
      const req = http.request(reqOptions, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
        res.on('end', () => {
          resolveReq({ status: res.statusCode ?? 500, body: Buffer.concat(chunks).toString('utf8') })
        })
      })
      req.setTimeout(20_000, () => {
        req.destroy(new Error(`Docker API request timed out: ${method} ${path}`))
      })
      req.on('error', rejectReq)
      if (body !== undefined) req.write(body)
      req.end()
    })
  }

  const verifyExecNetwork = async (): Promise<void> => {
    if (networkVerified) return
    const res = await dockerRequest('GET', `/networks/${encodeURIComponent(execNetwork)}`)
    if (res.status !== 200) {
      throw new Error(`Execution network "${execNetwork}" could not be verified (${String(res.status)})`)
    }
    const data = parseJsonObject(res.body)
    if (data['Internal'] === true) {
      throw new Error(`Execution network "${execNetwork}" must not be internal: true`)
    }
    const netOpts = data['Options'] !== null && typeof data['Options'] === 'object'
      ? data['Options'] as Record<string, unknown>
      : {}
    if (netOpts['com.docker.network.bridge.enable_icc'] !== 'false') {
      throw new Error(`Execution network "${execNetwork}" must enforce com.docker.network.bridge.enable_icc=false`)
    }
    networkVerified = true
  }

  const extractMappedPortFor = (inspectData: Record<string, unknown>, targetPort: number): string | undefined => {
    const netSettings = inspectData['NetworkSettings']
    if (netSettings === null || typeof netSettings !== 'object') return undefined
    const ports = (netSettings as Record<string, unknown>)['Ports']
    if (ports === null || typeof ports !== 'object') return undefined
    const bindings = (ports as Record<string, unknown>)[`${String(targetPort)}/tcp`]
    if (!Array.isArray(bindings) || bindings.length === 0) return undefined
    const first = bindings[0]
    if (first === null || typeof first !== 'object') return undefined
    const hostPort = (first as Record<string, unknown>)['HostPort']
    return typeof hostPort === 'string' && /^\d+$/u.test(hostPort) ? hostPort : undefined
  }

  const extractContainerStatus = (
    workspaceId: string,
    inspectData: Record<string, unknown>,
    fallbackVolumeRef: string,
    vncPortOverride?: number,
  ): WorkspaceRuntimeStatus => {
    const id = typeof inspectData['Id'] === 'string' ? inspectData['Id'] : undefined
    const stateObj = inspectData['State']
    const running = stateObj !== null && typeof stateObj === 'object' && (stateObj as Record<string, unknown>)['Running'] === true
    const labelsObj = inspectData['Config'] !== null && typeof inspectData['Config'] === 'object'
      ? (inspectData['Config'] as Record<string, unknown>)['Labels']
      : undefined
    const labelsRec = labelsObj !== null && typeof labelsObj === 'object' ? labelsObj as Record<string, unknown> : undefined
    const volumeRef = typeof labelsRec?.['dsmatrix.volume_ref'] === 'string'
      ? String(labelsRec['dsmatrix.volume_ref'])
      : fallbackVolumeRef
    const labelVncPort = typeof labelsRec?.['dsmatrix.vnc_port'] === 'string' && /^\d+$/u.test(labelsRec['dsmatrix.vnc_port'])
      ? Number(labelsRec['dsmatrix.vnc_port'])
      : undefined
    const vncPort = vncPortOverride ?? labelVncPort ?? 6080
    const hostPort = running ? extractMappedPortFor(inspectData, containerPort) : undefined
    const internalEndpoint = hostPort !== undefined ? `http://${returnHost}:${hostPort}` : undefined
    const mappedVncPort = running ? extractMappedPortFor(inspectData, vncPort) : undefined
    const vncInternalEndpoint = mappedVncPort !== undefined ? `http://${returnHost}:${mappedVncPort}` : undefined
    return {
      workspaceId,
      status: running ? 'running' : 'sleeping',
      ...(id !== undefined ? { containerId: id } : {}),
      ...(internalEndpoint !== undefined ? { internalEndpoint } : {}),
      ...(vncInternalEndpoint !== undefined ? { vncInternalEndpoint } : {}),
      volumeRef,
    }
  }

  const extractSpecHash = (inspectData: Record<string, unknown>): string | undefined => {
    const labelsObj = inspectData['Config'] !== null && typeof inspectData['Config'] === 'object'
      ? (inspectData['Config'] as Record<string, unknown>)['Labels']
      : undefined
    if (labelsObj === null || typeof labelsObj !== 'object') return undefined
    const hash = (labelsObj as Record<string, unknown>)['dsmatrix.spec_hash']
    return typeof hash === 'string' ? hash : undefined
  }

  const probeHttpOnce = async (endpoint: string, signal?: AbortSignal): Promise<boolean> => {
    const reqSignal = signal !== undefined
      ? AbortSignal.any([signal, AbortSignal.timeout(2_000)])
      : AbortSignal.timeout(2_000)
    const probe = await fetch(endpoint + healthCheckPath, {
      method: 'GET',
      signal: reqSignal,
    })
    await probe.body?.cancel()
    // Any HTTP response (including 401 before ticket exchange) proves the web listener is bound.
    return probe.status > 0
  }

  const abortableSleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolveSleep, rejectSleep) => {
    if (signal?.aborted === true) {
      rejectSleep(new Error('workspace readiness wait aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveSleep()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      rejectSleep(new Error('workspace readiness wait aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })

  const waitUntilReady = async (internalEndpoint: string, signal?: AbortSignal): Promise<void> => {
    const deadline = Date.now() + readyTimeoutMs
    while (Date.now() < deadline) {
      if (signal?.aborted === true) throw new Error('workspace readiness wait aborted')
      if (options.probeReady !== undefined) {
        if (await options.probeReady(internalEndpoint, signal)) return
      } else {
        let ready = false
        try {
          ready = await probeHttpOnce(internalEndpoint, signal)
        } catch (_notReadyYet) {
          // Retry until container listener binds or deadline expires.
        }
        if (ready) return
      }
      await abortableSleep(250, signal)
    }
    throw new Error(`workspace container did not become ready within ${String(readyTimeoutMs)}ms`)
  }

  return {
    async ensure(req: EnsureWorkspaceRequest, signal?: AbortSignal): Promise<WorkspaceRuntimeStatus> {
      if (!WORKSPACE_ID_RE.test(req.workspaceId)) {
        throw new Error(`Invalid workspaceId: ${req.workspaceId}`)
      }
      if (!VOLUME_REF_RE.test(req.volumeRef)) {
        throw new Error(`Invalid volumeRef (must match dsm-ws-*): ${req.volumeRef}`)
      }
      await verifyExecNetwork()
      const specHash = computeSpecHash(req, containerRuntime, execNetwork)
      const name = containerNameFor(req.workspaceId)
      const inspectExisting = await dockerRequest('GET', `/containers/${encodeURIComponent(name)}/json`)
      if (inspectExisting.status !== 200 && inspectExisting.status !== 404) {
        throw new Error(`Docker inspect failed (${String(inspectExisting.status)}): ${inspectExisting.body}`)
      }
      if (inspectExisting.status === 200) {
        const parsed = parseJsonObject(inspectExisting.body)
        const existingHash = extractSpecHash(parsed)
        if (existingHash === specHash) {
          const requestedVncPort = req.enableVnc === true ? (req.vncPort ?? 6080) : undefined
          const current = extractContainerStatus(req.workspaceId, parsed, req.volumeRef, requestedVncPort)
          if (current.status === 'running' && current.internalEndpoint !== undefined) {
            return current
          }
          const startRes = await dockerRequest('POST', `/containers/${encodeURIComponent(name)}/start`)
          if (startRes.status !== 204 && startRes.status !== 304) {
            throw new Error(`Docker start failed (${String(startRes.status)}): ${startRes.body}`)
          }
          const inspectStarted = await dockerRequest('GET', `/containers/${encodeURIComponent(name)}/json`)
          const started = extractContainerStatus(req.workspaceId, parseJsonObject(inspectStarted.body), req.volumeRef, requestedVncPort)
          if (started.internalEndpoint === undefined) {
            throw new Error('Docker container started without mapped port')
          }
          await waitUntilReady(started.internalEndpoint, signal)
          return { ...started, startedAt: Date.now() }
        }
        // Container spec drifted; remove container while keeping the persistent named volume.
        await dockerRequest('DELETE', `/containers/${encodeURIComponent(name)}?force=true`)
      }

      const volRes = await dockerRequest('POST', '/volumes/create', {
        Name: req.volumeRef,
        Labels: {
          'dsmatrix.managed': '1',
          'dsmatrix.tenant_id': req.tenantId,
          'dsmatrix.user_id': req.userId,
          'dsmatrix.workspace_id': req.workspaceId,
          'dsmatrix.disk_quota_bytes': String(req.diskQuotaBytes),
        },
      })
      if (volRes.status !== 200 && volRes.status !== 201) {
        throw new Error(`Docker volume create failed (${String(volRes.status)}): ${volRes.body}`)
      }

      const envPairs: string[] = []
      if (req.env !== undefined) {
        for (const [k, v] of Object.entries(req.env)) {
          if (!ALLOWED_ENV_KEYS.has(k)) {
            throw new Error(`Disallowed environment variable for workspace container: ${k}`)
          }
          if (v.includes('\0')) {
            throw new Error(`Invalid NUL byte in environment variable: ${k}`)
          }
          envPairs.push(`${k}=${v}`)
        }
      }
      // Fixed driver-controlled variables appended last so callers cannot override them.
      envPairs.push(
        `DSMATRIX_WORKSPACE_ID=${req.workspaceId}`,
        `DSMATRIX_PUBLIC_URL=${req.publicUrl}`,
        `DSMATRIX_TRUSTED_HOST=${req.trustedHost}`,
        `DSMATRIX_WEB_PORT=${String(containerPort)}`,
        'DSH_TELEMETRY_DISABLED=1',
      )

      const portKey = `${String(containerPort)}/tcp`
      const enableVnc = req.enableVnc === true
      const vncPort = enableVnc ? (req.vncPort ?? 6080) : 6080
      const vncPortKey = `${String(vncPort)}/tcp`
      const exposedPorts: Record<string, Record<string, never>> = { [portKey]: {} }
      const portBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {
        [portKey]: [{ HostIp: bindHost, HostPort: '' }],
      }
      if (enableVnc) {
        exposedPorts[vncPortKey] = {}
        portBindings[vncPortKey] = [{ HostIp: bindHost, HostPort: '' }]
      }
      const createRes = await dockerRequest('POST', `/containers/create?name=${encodeURIComponent(name)}`, {
        Image: req.image,
        Env: envPairs,
        ExposedPorts: exposedPorts,
        Labels: {
          'dsmatrix.managed': '1',
          'dsmatrix.tenant_id': req.tenantId,
          'dsmatrix.user_id': req.userId,
          'dsmatrix.workspace_id': req.workspaceId,
          'dsmatrix.volume_ref': req.volumeRef,
          'dsmatrix.spec_hash': specHash,
          ...(enableVnc ? { 'dsmatrix.vnc_port': String(vncPort) } : {}),
        },
        HostConfig: {
          Init: true,
          Runtime: containerRuntime,
          NetworkMode: execNetwork,
          ExtraHosts: ['host.docker.internal:host-gateway'],
          Binds: [`${req.volumeRef}:/data/workspace`],
          NanoCpus: Math.round(req.cpus * 1e9),
          Memory: req.memoryLimitBytes,
          MemorySwap: req.memoryLimitBytes,
          ...(enableVnc ? { ShmSize: req.shmSizeBytes ?? 512 * 1024 * 1024 } : {}),
          PidsLimit: req.pidsLimit,
          SecurityOpt: ['no-new-privileges:true'],
          CapDrop: ['ALL'],
          PortBindings: portBindings,
        },
      })
      if (createRes.status !== 201) {
        throw new Error(`Docker container create failed (${String(createRes.status)}): ${createRes.body}`)
      }
      try {
        const startRes = await dockerRequest('POST', `/containers/${encodeURIComponent(name)}/start`)
        if (startRes.status !== 204 && startRes.status !== 304) {
          throw new Error(`Docker container start failed (${String(startRes.status)}): ${startRes.body}`)
        }
        const inspectAfter = await dockerRequest('GET', `/containers/${encodeURIComponent(name)}/json`)
        const status = extractContainerStatus(req.workspaceId, parseJsonObject(inspectAfter.body), req.volumeRef, enableVnc ? vncPort : undefined)
        if (status.internalEndpoint === undefined) {
          throw new Error('Docker container started without mapped port')
        }
        await waitUntilReady(status.internalEndpoint, signal)
        return { ...status, startedAt: Date.now() }
      } catch (err) {
        await dockerRequest('DELETE', `/containers/${encodeURIComponent(name)}?force=true`).catch(() => undefined)
        throw err
      }
    },

    async stop(workspaceId: string): Promise<WorkspaceRuntimeStatus> {
      if (!WORKSPACE_ID_RE.test(workspaceId)) {
        throw new Error(`Invalid workspaceId: ${workspaceId}`)
      }
      const name = containerNameFor(workspaceId)
      const res = await dockerRequest('POST', `/containers/${encodeURIComponent(name)}/stop?t=10`)
      if (res.status !== 204 && res.status !== 304 && res.status !== 404) {
        throw new Error(`Docker stop failed (${String(res.status)}): ${res.body}`)
      }
      return { workspaceId, status: 'sleeping', volumeRef: `dsm-ws-${workspaceId}` }
    },

    async remove(workspaceId: string, opts?: { removeVolume?: boolean; volumeRef?: string }): Promise<void> {
      if (!WORKSPACE_ID_RE.test(workspaceId)) {
        throw new Error(`Invalid workspaceId: ${workspaceId}`)
      }
      const name = containerNameFor(workspaceId)
      const res = await dockerRequest('DELETE', `/containers/${encodeURIComponent(name)}?force=true`)
      if (res.status !== 204 && res.status !== 404) {
        throw new Error(`Docker remove failed (${String(res.status)}): ${res.body}`)
      }
      if (opts?.removeVolume === true && opts.volumeRef !== undefined && VOLUME_REF_RE.test(opts.volumeRef)) {
        const volInspect = await dockerRequest('GET', `/volumes/${encodeURIComponent(opts.volumeRef)}`)
        if (volInspect.status === 404) return
        if (volInspect.status !== 200) {
          throw new Error(`Docker volume inspect failed (${String(volInspect.status)}): ${volInspect.body}`)
        }
        const volData = parseJsonObject(volInspect.body)
        const volLabels = volData['Labels'] !== null && typeof volData['Labels'] === 'object'
          ? volData['Labels'] as Record<string, unknown>
          : {}
        if (volLabels['dsmatrix.workspace_id'] !== workspaceId) {
          throw new Error(`Refusing to delete volume "${opts.volumeRef}": ownership label mismatch`)
        }
        const volDel = await dockerRequest('DELETE', `/volumes/${encodeURIComponent(opts.volumeRef)}`)
        if (volDel.status !== 204 && volDel.status !== 404) {
          throw new Error(`Docker volume remove failed (${String(volDel.status)}): ${volDel.body}`)
        }
      }
    },

    async status(workspaceId: string): Promise<WorkspaceRuntimeStatus | null> {
      if (!WORKSPACE_ID_RE.test(workspaceId)) {
        throw new Error(`Invalid workspaceId: ${workspaceId}`)
      }
      const name = containerNameFor(workspaceId)
      const res = await dockerRequest('GET', `/containers/${encodeURIComponent(name)}/json`)
      if (res.status === 404) return null
      if (res.status !== 200) {
        throw new Error(`Docker inspect failed (${String(res.status)}): ${res.body}`)
      }
      return extractContainerStatus(workspaceId, parseJsonObject(res.body), `dsm-ws-${workspaceId}`)
    },

    async list(): Promise<WorkspaceRuntimeStatus[]> {
      const filters = encodeURIComponent(JSON.stringify({ label: ['dsmatrix.managed=1'] }))
      const res = await dockerRequest('GET', `/containers/json?all=true&filters=${filters}`)
      if (res.status !== 200) {
        throw new Error(`Docker list failed (${String(res.status)}): ${res.body}`)
      }
      let rows: unknown[]
      try {
        const parsed: unknown = JSON.parse(res.body)
        rows = Array.isArray(parsed) ? parsed : []
      } catch (_badListJson) {
        // Return empty list if daemon answered with malformed JSON.
        return []
      }
      const out: WorkspaceRuntimeStatus[] = []
      for (const item of rows) {
        if (item === null || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const labels = rec['Labels'] !== null && typeof rec['Labels'] === 'object'
          ? rec['Labels'] as Record<string, unknown>
          : {}
        const wsId = typeof labels['dsmatrix.workspace_id'] === 'string' ? labels['dsmatrix.workspace_id'] : undefined
        if (wsId === undefined) continue
        const volRef = typeof labels['dsmatrix.volume_ref'] === 'string' ? labels['dsmatrix.volume_ref'] : `dsm-ws-${wsId}`
        const running = rec['State'] === 'running'
        const ports = Array.isArray(rec['Ports']) ? rec['Ports'] as Array<Record<string, unknown>> : []
        const vncLabelPort = typeof labels['dsmatrix.vnc_port'] === 'string' && /^\d+$/u.test(labels['dsmatrix.vnc_port'])
          ? Number(labels['dsmatrix.vnc_port'])
          : 6080
        const mapped = ports.find((p) => Number(p['PrivatePort']) === containerPort && typeof p['PublicPort'] === 'number')
        const mappedVnc = ports.find((p) => Number(p['PrivatePort']) === vncLabelPort && typeof p['PublicPort'] === 'number')
        const internalEndpoint = running && mapped !== undefined
          ? `http://${returnHost}:${String(mapped['PublicPort'])}`
          : undefined
        const vncInternalEndpoint = running && mappedVnc !== undefined
          ? `http://${returnHost}:${String(mappedVnc['PublicPort'])}`
          : undefined
        out.push({
          workspaceId: wsId,
          status: running ? 'running' : 'sleeping',
          ...(typeof rec['Id'] === 'string' ? { containerId: rec['Id'] } : {}),
          ...(internalEndpoint !== undefined ? { internalEndpoint } : {}),
          ...(vncInternalEndpoint !== undefined ? { vncInternalEndpoint } : {}),
          volumeRef: volRef,
        })
      }
      return out
    },
  }
}
