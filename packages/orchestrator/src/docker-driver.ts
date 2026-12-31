/**
 * Least-privilege Docker Engine HTTP-over-Unix-Socket driver.
 * Enforces image allowlist, `runc`/`runsc` runtime, `dsmatrix-exec-net` network
 * isolation, `no-new-privileges`, `CapDrop: ALL`, memory/CPU/PID limits, and
 * named volume prefix boundaries.
 */

import { randomBytes } from 'node:crypto'
import dns from 'node:dns/promises'
import http from 'node:http'
import net from 'node:net'
import {
  ALLOWED_RUNTIMES,
  VOLUME_REF_RE,
  WORKSPACE_ID_RE,
  buildAllowlistedEnvList,
  computeSpecHash as computeSharedSpecHash,
  defaultWorkspaceVolumeRef,
  stripWorkspaceIdPrefix,
} from './driver-common.ts'
import type { ContainerRuntimeDriver, ContainerRuntimeName, EnsureWorkspaceRequest, WorkspaceRuntimeStatus, WorkspaceVolumeInfo } from './types.ts'

export interface DockerDriverOptions {
  socketPath?: string
  containerRuntime?: ContainerRuntimeName
  /** Explicit allowlist of Docker runtimes callers may select via runtimeClass (defaults to [containerRuntime]). */
  allowedRuntimeClasses?: readonly string[]
  execNetwork?: string
  bindHost?: string
  returnHost?: string
  containerPort?: number
  readyTimeoutMs?: number
  healthCheckPath?: string
  /** Optional Docker volume driver supporting hard size quotas (e.g. local-xfs/zfs/lvm). */
  volumeDriver?: string
  /** Optional DriverOpts key for volume size quota (e.g. 'size'), passed as `<MiB>M`. */
  volumeSizeOption?: string
  /** When true, also sets container `HostConfig.StorageOpt.size` (requires overlay2 + XFS pquota). */
  storageOptSize?: boolean
  /** Optional override for integration tests against a loopback Docker API stub. */
  httpBaseUrl?: string
  /** Optional readiness probe override for tests. */
  probeReady?: (internalEndpoint: string, signal?: AbortSignal) => Promise<boolean>
  /** Optional IPv4 DNS lookup override for testing `bindHost: 'auto'` bridge resolution. */
  dnsLookup?: (hostname: string) => Promise<string | null>
}

interface DockerResponse {
  status: number
  body: string
}

interface DockerRawResponse {
  status: number
  body: Buffer
}

const MAX_FAILURE_LOG_CHARS = 1_200
const WORKSPACE_VOLUME_UID_LABEL = 'dsmatrix.uid'
const WORKSPACE_TARGET_UID = '10001'
const RECONCILE_VOLUME_UID_SCRIPT = [
  'target_uid=$(id -u dsmatrix 2>/dev/null || echo 10001)',
  'target_gid=$(id -g dsmatrix 2>/dev/null || echo 10001)',
  'mismatch=$(find /data/workspace -xdev \\( ! -uid "$target_uid" -o ! -gid "$target_gid" \\) -print -quit 2>/dev/null)',
  'find_rc=$?',
  'if [ "$find_rc" -ne 0 ] || [ -n "$mismatch" ]; then',
  '  chown -R -P -h "${target_uid}:${target_gid}" /data/workspace',
  'fi',
].join('\n')

function redactSensitiveLogText(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/giu, '$1 [REDACTED]')
    .replace(/\b(?:sk|kb)-dsmatrix-[A-Za-z0-9._-]{6,}/giu, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, '[REDACTED]')
    .replace(
      /(\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTHORIZATION|COOKIE|CREDENTIAL|PRIVATE_KEY)[A-Z0-9_]*\s*[=:]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/giu,
      '$1[REDACTED]',
    )
    .replace(
      /("(?:[^"]*(?:token|secret|password|passwd|api_?key|authorization|cookie|credential|private_key)[^"]*)"\s*:\s*)"[^"\r\n]*"/giu,
      '$1"[REDACTED]"',
    )
}

function stripControlChars(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 9 || code === 10 || code === 13 || (code >= 0x20 && code !== 0x7f)) {
      out += text[i]
    }
  }
  return out
}

function decodeDockerLogs(buf: Buffer): string {
  if (buf.byteLength === 0) return ''
  let offset = 0
  const parts: string[] = []
  let framed = true
  while (offset + 8 <= buf.byteLength) {
    const streamType = buf[offset]
    if ((streamType !== 1 && streamType !== 2 && streamType !== 0) || buf[offset + 1] !== 0 || buf[offset + 2] !== 0 || buf[offset + 3] !== 0) {
      framed = false
      break
    }
    const frameLen = buf.readUInt32BE(offset + 4)
    offset += 8
    if (offset + frameLen > buf.byteLength) {
      parts.push(buf.subarray(offset).toString('utf8'))
      offset = buf.byteLength
      break
    }
    parts.push(buf.subarray(offset, offset + frameLen).toString('utf8'))
    offset += frameLen
  }
  if (framed && parts.length > 0 && (offset === buf.byteLength || buf.byteLength - offset < 8)) {
    return parts.join('')
  }
  return buf.toString('utf8')
}

const FORBIDDEN_NETWORKS = new Set([
  'host',
  'bridge',
  'default',
  'dsmatrix-backend-net',
  'dsmatrix-app-net',
  'dsmatrix-runner-net',
  'dsmatrix-browser-net',
  'dsmatrix-im-net',
])

function isForbiddenNetwork(name: string): boolean {
  const lower = name.trim().toLowerCase()
  if (lower === '' || FORBIDDEN_NETWORKS.has(lower)) return true
  if (lower.startsWith('container:') || lower.startsWith('service:')) return true
  if (lower.includes('backend')) return true
  return false
}

function computeSpecHash(
  req: EnsureWorkspaceRequest,
  runtime: ContainerRuntimeName,
  execNetwork: string,
  extra?: Record<string, unknown>,
  effectiveRuntimeClass?: string,
): string {
  return computeSharedSpecHash(req, runtime, execNetwork, extra, effectiveRuntimeClass)
}

export function dockerContainerNameFor(workspaceId: string): string {
  return `dsmatrix-workspace-${stripWorkspaceIdPrefix(workspaceId)}`
}

function legacyContainerNameFor(workspaceId: string): string {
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
  const volumeDriver = options.volumeDriver?.trim() || undefined
  const rawVolumeSizeOption = options.volumeSizeOption?.trim() || undefined
  const storageOptSize = options.storageOptSize === true
  const ALLOWED_LOCAL_DRIVER_OPTS = new Set(['o', 'type', 'device'])
  if (volumeDriver === 'local' && rawVolumeSizeOption !== undefined && !ALLOWED_LOCAL_DRIVER_OPTS.has(rawVolumeSizeOption)) {
    throw new Error(`Docker local volume driver does not support volumeSizeOption "${rawVolumeSizeOption}"`)
  }
  const volumeSizeOption = rawVolumeSizeOption ?? (volumeDriver !== undefined && volumeDriver !== 'local' ? 'size' : undefined)
  const diskQuotaEnforced = volumeDriver !== undefined && volumeDriver !== 'local' && volumeSizeOption !== undefined
  let networkVerified = false
  let resolvedBindHost: string | undefined
  const reconciledVolumeKeys = new Set<string>()
  const clearReconciledVolumeKeys = (volumeRef: string): void => {
    const prefix = `${volumeRef}::`
    for (const key of reconciledVolumeKeys) {
      if (key.startsWith(prefix)) reconciledVolumeKeys.delete(key)
    }
  }

  const MAX_DOCKER_LOG_BYTES = 64 * 1024

  const dockerRequestRaw = (
    method: string,
    path: string,
    payload?: unknown,
    reqOpts?: { maxBytes?: number; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<DockerRawResponse> => {
    const signal = reqOpts?.signal
    if (signal?.aborted === true) {
      return Promise.reject(new Error(`Docker API request aborted: ${method} ${path}`))
    }
    const maxBytes = reqOpts?.maxBytes
    const timeoutMs = reqOpts?.timeoutMs ?? 20_000
    const body = payload === undefined ? undefined : JSON.stringify(payload)
    const headers: Record<string, string> = {}
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(Buffer.byteLength(body, 'utf8'))
    }
    return new Promise((resolveReq, rejectReq) => {
      let settled = false
      let onAbort: (() => void) | undefined
      const cleanup = (): void => {
        if (onAbort !== undefined) {
          signal?.removeEventListener('abort', onAbort)
          onAbort = undefined
        }
      }
      const finishResolve = (val: DockerRawResponse): void => {
        if (settled) return
        settled = true
        cleanup()
        resolveReq(val)
      }
      const finishReject = (err: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        rejectReq(err)
      }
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
        let totalBytes = 0
        let truncated = false
        res.on('data', (chunk: Buffer) => {
          if (truncated) return
          if (maxBytes !== undefined && totalBytes + chunk.byteLength > maxBytes) {
            const remain = maxBytes - totalBytes
            if (remain > 0) chunks.push(chunk.subarray(0, remain))
            truncated = true
            res.destroy()
            finishResolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks) })
            return
          }
          totalBytes += chunk.byteLength
          chunks.push(chunk)
        })
        res.on('end', () => {
          finishResolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks) })
        })
        res.on('error', (err) => {
          if (truncated) finishResolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks) })
          else finishReject(err)
        })
      })
      if (signal !== undefined) {
        onAbort = (): void => {
          const err = new Error(`Docker API request aborted: ${method} ${path}`)
          req.destroy(err)
          finishReject(err)
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      req.setTimeout(timeoutMs, () => {
        const err = new Error(`Docker API request timed out: ${method} ${path}`)
        req.destroy(err)
        finishReject(err)
      })
      req.on('error', (err) => {
        finishReject(err)
      })
      if (body !== undefined) req.write(body)
      req.end()
    })
  }

  const dockerRequest = async (
    method: string,
    path: string,
    payload?: unknown,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<DockerResponse> => {
    const raw = await dockerRequestRaw(
      method,
      path,
      payload,
      signal !== undefined || timeoutMs !== undefined
        ? { ...(signal !== undefined ? { signal } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) }
        : undefined,
    )
    return { status: raw.status, body: raw.body.toString('utf8') }
  }

  const verifyExecNetwork = async (signal?: AbortSignal): Promise<void> => {
    if (networkVerified) return
    let res = await dockerRequest('GET', `/networks/${encodeURIComponent(execNetwork)}`, undefined, signal)
    if (res.status === 404) {
      // Compose does not create unused top-level networks; auto-create the isolated exec bridge on demand.
      const createRes = await dockerRequest('POST', '/networks/create', {
        Name: execNetwork,
        CheckDuplicate: true,
        Driver: 'bridge',
        Internal: false,
        Options: {
          'com.docker.network.bridge.enable_icc': 'false',
        },
        Labels: {
          'dsmatrix.managed': '1',
          'dsmatrix.role': 'exec-network',
        },
      }, signal)
      if (createRes.status !== 201 && createRes.status !== 200 && createRes.status !== 409) {
        throw new Error(`Execution network "${execNetwork}" could not be created (${String(createRes.status)}): ${createRes.body}`)
      }
      res = await dockerRequest('GET', `/networks/${encodeURIComponent(execNetwork)}`, undefined, signal)
    }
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

  const isAborted = (sig?: AbortSignal): boolean => sig?.aborted === true

  const resolveEffectiveBindHost = async (signal?: AbortSignal): Promise<string> => {
    if (bindHost !== 'auto') return bindHost
    if (resolvedBindHost !== undefined) return resolvedBindHost
    if (isAborted(signal)) {
      throw new Error('bind host resolution aborted')
    }
    let resolvedIp: string | null = null
    let transientFailure = false
    if (options.dnsLookup !== undefined) {
      try {
        resolvedIp = await options.dnsLookup(returnHost)
      } catch (dnsErr) {
        if (isAborted(signal)) throw dnsErr
        transientFailure = true
      }
    } else if (net.isIPv4(returnHost)) {
      resolvedIp = returnHost
    } else {
      let lookupResult: { address: string } | undefined
      try {
        lookupResult = await dns.lookup(returnHost, { family: 4 })
      } catch (dnsErr) {
        if (isAborted(signal)) throw dnsErr
        transientFailure = true
      }
      if (lookupResult !== undefined) resolvedIp = lookupResult.address
    }
    if (resolvedIp !== null && net.isIPv4(resolvedIp) && !resolvedIp.startsWith('127.') && resolvedIp !== '0.0.0.0') {
      let bridgeRes: DockerResponse | undefined
      try {
        bridgeRes = await dockerRequest('GET', '/networks/bridge', undefined, signal)
      } catch (bridgeErr) {
        if (isAborted(signal)) throw bridgeErr
        transientFailure = true
      }
      if (bridgeRes !== undefined && bridgeRes.status === 200) {
        const bridgeData = parseJsonObject(bridgeRes.body)
        const ipam = bridgeData['IPAM'] !== null && typeof bridgeData['IPAM'] === 'object'
          ? bridgeData['IPAM'] as Record<string, unknown>
          : undefined
        const configs = Array.isArray(ipam?.['Config']) ? ipam['Config'] : []
        const gateways = new Set<string>()
        for (const cfg of configs) {
          if (cfg === null || typeof cfg !== 'object') continue
          const gw = (cfg as Record<string, unknown>)['Gateway']
          if (typeof gw === 'string' && net.isIPv4(gw.trim())) gateways.add(gw.trim())
        }
        if (gateways.has(resolvedIp)) {
          resolvedBindHost = resolvedIp
          return resolvedBindHost
        }
      } else if (bridgeRes !== undefined) {
        transientFailure = true
      }
    }
    if (!transientFailure && !isAborted(signal)) {
      resolvedBindHost = '127.0.0.1'
    }
    return '127.0.0.1'
  }

  const deleteDockerVolumeWithRetry = async (volumeRef: string): Promise<void> => {
    const delays = [150, 300, 450]
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      const volDel = await dockerRequest('DELETE', `/volumes/${encodeURIComponent(volumeRef)}`)
      if (volDel.status === 204 || volDel.status === 404) return
      if (volDel.status === 409 && attempt < delays.length) {
        await new Promise((r) => setTimeout(r, delays[attempt]))
        continue
      }
      throw new Error(`Docker volume remove failed (${String(volDel.status)}): ${volDel.body}`)
    }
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
    const tenantId = typeof labelsRec?.['dsmatrix.tenant_id'] === 'string' && labelsRec['dsmatrix.tenant_id'] !== ''
      ? labelsRec['dsmatrix.tenant_id']
      : undefined
    const rawCreated = typeof inspectData['Created'] === 'string' ? Date.parse(inspectData['Created']) : Number.NaN
    const createdAt = Number.isFinite(rawCreated) ? rawCreated : undefined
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
      ...(tenantId !== undefined ? { tenantId } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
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

  const inspectContainerState = async (
    name: string,
    signal?: AbortSignal,
  ): Promise<{ running: boolean; status: string; exitCode?: number; oomKilled: boolean; error: string } | undefined> => {
    if (signal?.aborted === true) return undefined
    let res: DockerResponse
    try {
      res = await dockerRequest('GET', `/containers/${encodeURIComponent(name)}/json`, undefined, signal)
    } catch (_inspectErr) {
      // Ignore transient Docker inspect failure during readiness polling.
      return undefined
    }
    if (res.status !== 200) return undefined
    const parsed = parseJsonObject(res.body)
    const stateVal = parsed['State']
    if (stateVal === null || typeof stateVal !== 'object' || Array.isArray(stateVal)) return undefined
    const stateObj = stateVal as Record<string, unknown>
    return {
      running: stateObj['Running'] === true,
      status: typeof stateObj['Status'] === 'string' ? stateObj['Status'] : 'unknown',
      ...(typeof stateObj['ExitCode'] === 'number' ? { exitCode: stateObj['ExitCode'] } : {}),
      oomKilled: stateObj['OOMKilled'] === true,
      error: typeof stateObj['Error'] === 'string' ? stateObj['Error'] : '',
    }
  }

  const readContainerFailureDetail = async (
    name: string,
    existingState?: { running: boolean; status: string; exitCode?: number; oomKilled: boolean; error: string },
    signal?: AbortSignal,
  ): Promise<string> => {
    if (signal?.aborted === true) return ''
    const parts: string[] = []
    const state = existingState ?? await inspectContainerState(name, signal)
    if (state !== undefined) {
      parts.push(`status=${state.status}`)
      if (state.exitCode !== undefined) parts.push(`exitCode=${String(state.exitCode)}`)
      if (state.oomKilled) parts.push('oomKilled=true')
      if (state.error !== '') parts.push(`error=${state.error}`)
    }
    let logRes: DockerRawResponse | undefined
    try {
      logRes = await dockerRequestRaw(
        'GET',
        `/containers/${encodeURIComponent(name)}/logs?stdout=1&stderr=1&tail=30`,
        undefined,
        { maxBytes: MAX_DOCKER_LOG_BYTES, ...(signal !== undefined ? { signal } : {}) },
      )
    } catch (_logErr) {
      // Ignore log read errors when Docker daemon does not expose container logs.
    }
    if (logRes !== undefined && logRes.status === 200) {
      const normalized = stripControlChars(redactSensitiveLogText(decodeDockerLogs(logRes.body)))
        .replace(/\s+/gu, ' ')
        .trim()
      const logTail = normalized.length <= MAX_FAILURE_LOG_CHARS
        ? normalized
        : `...${normalized.slice(-MAX_FAILURE_LOG_CHARS)}`
      if (logTail !== '') parts.push(`logs=${logTail}`)
    }
    return parts.join(', ')
  }

  const waitUntilReady = async (name: string, internalEndpoint: string, signal?: AbortSignal): Promise<void> => {
    const deadline = Date.now() + readyTimeoutMs
    let attempt = 0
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
      attempt += 1
      if (attempt % 4 === 0) {
        const state = await inspectContainerState(name, signal)
        if (state !== undefined && !state.running) {
          const detail = await readContainerFailureDetail(name, state, signal)
          console.error(`[orchestrator:docker] workspace container ${name} exited before ready (${detail})`)
          throw new Error(`workspace container exited before becoming ready (${detail})`)
        }
      }
      await abortableSleep(250, signal)
    }
    if (signal?.aborted === true) throw new Error('workspace readiness wait aborted')
    const detail = await readContainerFailureDetail(name, undefined, signal)
    const suffix = detail !== '' ? ` (${detail})` : ''
    console.error(`[orchestrator:docker] workspace container ${name} timed out after ${String(readyTimeoutMs)}ms${suffix}`)
    throw new Error(`workspace container did not become ready within ${String(readyTimeoutMs)}ms${suffix}`)
  }

  const reconcileLegacyVolumeOwnership = async (
    req: EnsureWorkspaceRequest,
    effectiveRuntime: ContainerRuntimeName,
    signal?: AbortSignal,
  ): Promise<void> => {
    const helperName = `dsmatrix-volfix-${stripWorkspaceIdPrefix(req.workspaceId)}-${randomBytes(4).toString('hex')}`
    try {
      const createRes = await dockerRequest('POST', `/containers/create?name=${encodeURIComponent(helperName)}`, {
        Image: req.image,
        User: '0:0',
        Entrypoint: ['/bin/sh', '-c'],
        Cmd: [RECONCILE_VOLUME_UID_SCRIPT],
        Labels: {
          'dsmatrix.helper': 'volume-uid-reconcile',
          'dsmatrix.workspace_id': req.workspaceId,
          'dsmatrix.volume_ref': req.volumeRef,
        },
        HostConfig: {
          Runtime: effectiveRuntime,
          NetworkMode: 'none',
          Binds: [`${req.volumeRef}:/data/workspace`],
          Memory: 256 * 1024 * 1024,
          MemorySwap: 256 * 1024 * 1024,
          PidsLimit: 32,
          SecurityOpt: ['no-new-privileges:true'],
          CapDrop: ['ALL'],
          CapAdd: ['CHOWN', 'FOWNER', 'DAC_OVERRIDE'],
        },
      }, signal)
      if (createRes.status !== 201) {
        throw new Error(`Docker volume UID reconcile container create failed (${String(createRes.status)}): ${createRes.body}`)
      }
      const startRes = await dockerRequest('POST', `/containers/${encodeURIComponent(helperName)}/start`, undefined, signal)
      if (startRes.status !== 204 && startRes.status !== 304) {
        throw new Error(`Docker volume UID reconcile container start failed (${String(startRes.status)}): ${startRes.body}`)
      }
      const waitSignal = signal !== undefined
        ? AbortSignal.any([signal, AbortSignal.timeout(60_000)])
        : AbortSignal.timeout(60_000)
      const waitRes = await dockerRequest('POST', `/containers/${encodeURIComponent(helperName)}/wait`, undefined, waitSignal, 65_000)
      if (waitRes.status !== 200) {
        throw new Error(`Docker volume UID reconcile wait failed (${String(waitRes.status)}): ${waitRes.body}`)
      }
      const waitData = parseJsonObject(waitRes.body)
      const statusCode = typeof waitData['StatusCode'] === 'number' ? waitData['StatusCode'] : 1
      if (statusCode !== 0) {
        const detail = await readContainerFailureDetail(helperName, undefined, signal)
        const suffix = detail !== '' ? ` (${detail})` : ''
        throw new Error(`Docker volume UID reconcile exited with status ${String(statusCode)}${suffix}`)
      }
    } finally {
      await dockerRequest('DELETE', `/containers/${encodeURIComponent(helperName)}?force=true`).catch(() => undefined)
    }
  }

  return {
    capabilities: {
      driver: 'docker',
      diskQuotaEnforced,
    },
    async ensure(req: EnsureWorkspaceRequest, signal?: AbortSignal): Promise<WorkspaceRuntimeStatus> {
      if (!WORKSPACE_ID_RE.test(req.workspaceId)) {
        throw new Error(`Invalid workspaceId: ${req.workspaceId}`)
      }
      if (!VOLUME_REF_RE.test(req.volumeRef)) {
        throw new Error(`Invalid volumeRef (must match dsmatrix-workspace-* or dsm-ws-*): ${req.volumeRef}`)
      }
      await verifyExecNetwork(signal)
      const effectiveBindHost = await resolveEffectiveBindHost(signal)
      const allowedDockerRuntimeSet = new Set<string>(
        options.allowedRuntimeClasses !== undefined
          ? options.allowedRuntimeClasses.map((s) => s.trim()).filter(Boolean)
          : [containerRuntime],
      )
      const effectiveRuntime = (req.runtimeClass !== undefined ? req.runtimeClass.trim() : containerRuntime) as ContainerRuntimeName
      if (!ALLOWED_RUNTIMES.has(effectiveRuntime) || !allowedDockerRuntimeSet.has(effectiveRuntime)) {
        throw Object.assign(new Error('runtime_class_not_allowed'), { status: 403 })
      }
      const specExtra: Record<string, unknown> = {}
      if (storageOptSize || diskQuotaEnforced) {
        specExtra['storageOptSize'] = storageOptSize
        specExtra['diskQuotaBytes'] = req.diskQuotaBytes
        specExtra['volumeDriver'] = volumeDriver ?? null
        specExtra['volumeSizeOption'] = volumeSizeOption ?? null
      }
      if (effectiveBindHost !== '127.0.0.1') {
        specExtra['bindHost'] = effectiveBindHost
      }
      const specHash = computeSpecHash(
        req,
        effectiveRuntime,
        execNetwork,
        Object.keys(specExtra).length > 0 ? specExtra : undefined,
        effectiveRuntime,
      )
      const name = dockerContainerNameFor(req.workspaceId)
      const legacyName = legacyContainerNameFor(req.workspaceId)
      const inspectExisting = await dockerRequest('GET', `/containers/${encodeURIComponent(name)}/json`, undefined, signal)
      if (inspectExisting.status !== 200 && inspectExisting.status !== 404) {
        throw new Error(`Docker inspect failed (${String(inspectExisting.status)}): ${inspectExisting.body}`)
      }
      let migratedLegacyVolumeRef: string | undefined
      if (inspectExisting.status === 404 && legacyName !== name) {
        const inspectLegacy = await dockerRequest('GET', `/containers/${encodeURIComponent(legacyName)}/json`, undefined, signal)
        if (inspectLegacy.status === 200) {
          const legacyData = parseJsonObject(inspectLegacy.body)
          const legacyConfig = legacyData['Config'] !== null && typeof legacyData['Config'] === 'object'
            ? legacyData['Config'] as Record<string, unknown>
            : undefined
          const legacyLabels = legacyConfig?.['Labels'] !== null && typeof legacyConfig?.['Labels'] === 'object' && !Array.isArray(legacyConfig?.['Labels'])
            ? legacyConfig['Labels'] as Record<string, unknown>
            : {}
          const legacyTenant = typeof legacyLabels['dsmatrix.tenant_id'] === 'string' && legacyLabels['dsmatrix.tenant_id'] !== ''
            ? legacyLabels['dsmatrix.tenant_id']
            : undefined
          if (
            legacyLabels['dsmatrix.managed'] === '1'
            && legacyLabels['dsmatrix.workspace_id'] === req.workspaceId
            && (legacyTenant === undefined || legacyTenant === req.tenantId)
          ) {
            if (
              typeof legacyLabels['dsmatrix.volume_ref'] === 'string'
              && legacyLabels['dsmatrix.volume_ref'].startsWith('dsm-ws-')
            ) {
              migratedLegacyVolumeRef = legacyLabels['dsmatrix.volume_ref']
            }
            // Migrate legacy `dsmatrix-ws-*` container name only after confirming DSMatrix ownership labels.
            await dockerRequest('DELETE', `/containers/${encodeURIComponent(legacyName)}?force=true`, undefined, signal)
          }
        }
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
          try {
            const startRes = await dockerRequest('POST', `/containers/${encodeURIComponent(name)}/start`, undefined, signal)
            if (startRes.status !== 204 && startRes.status !== 304) {
              throw new Error(`Docker start failed (${String(startRes.status)}): ${startRes.body}`)
            }
            const inspectStarted = await dockerRequest('GET', `/containers/${encodeURIComponent(name)}/json`, undefined, signal)
            const started = extractContainerStatus(req.workspaceId, parseJsonObject(inspectStarted.body), req.volumeRef, requestedVncPort)
            if (started.internalEndpoint === undefined) {
              throw new Error('Docker container started without mapped port')
            }
            await waitUntilReady(name, started.internalEndpoint, signal)
            return { ...started, startedAt: Date.now() }
          } catch (err) {
            // Stop the restarted container without propagating the aborted signal so it never leaks running.
            await dockerRequest('POST', `/containers/${encodeURIComponent(name)}/stop?t=5`).catch(() => undefined)
            throw err
          }
        }
        // Container spec drifted; send SIGTERM with grace period before removal so dsh flushes cleanly.
        const stateObj = parsed['State'] !== null && typeof parsed['State'] === 'object'
          ? parsed['State'] as Record<string, unknown>
          : undefined
        if (stateObj?.['Running'] === true) {
          await dockerRequest('POST', `/containers/${encodeURIComponent(name)}/stop?t=10`, undefined, signal)
        }
        const delRes = await dockerRequest('DELETE', `/containers/${encodeURIComponent(name)}?force=true`, undefined, signal)
        if (delRes.status !== 204 && delRes.status !== 404) {
          throw new Error(`Docker remove drifted container failed (${String(delRes.status)}): ${delRes.body}`)
        }
      }

      const fixedEnvNames = new Set([
        'DSMATRIX_WORKSPACE_ID',
        'DSMATRIX_PUBLIC_URL',
        'DSMATRIX_TRUSTED_HOST',
        'DSMATRIX_WEB_PORT',
        'DSH_TELEMETRY_DISABLED',
      ])
      const envPairs: string[] = []
      for (const [k, v] of buildAllowlistedEnvList(req.env, fixedEnvNames)) {
        envPairs.push(`${k}=${v}`)
      }
      // Fixed driver-controlled variables appended last so callers cannot override them.
      envPairs.push(
        `DSMATRIX_WORKSPACE_ID=${req.workspaceId}`,
        `DSMATRIX_PUBLIC_URL=${req.publicUrl}`,
        `DSMATRIX_TRUSTED_HOST=${req.trustedHost}`,
        `DSMATRIX_WEB_PORT=${String(containerPort)}`,
        'DSH_TELEMETRY_DISABLED=1',
      )

      const existingVolInspect = await dockerRequest('GET', `/volumes/${encodeURIComponent(req.volumeRef)}`, undefined, signal)
      if (existingVolInspect.status !== 200 && existingVolInspect.status !== 404) {
        throw new Error(`Docker volume inspect failed (${String(existingVolInspect.status)}): ${existingVolInspect.body}`)
      }
      const volumeExistedBefore = existingVolInspect.status === 200
      let needsLegacyVolumeUidReconcile = false
      if (volumeExistedBefore) {
        const volData = parseJsonObject(existingVolInspect.body)
        const volLabels = volData['Labels'] !== null && typeof volData['Labels'] === 'object' && !Array.isArray(volData['Labels'])
          ? volData['Labels'] as Record<string, unknown>
          : {}
        const isMigratingVerifiedLegacyVolume = migratedLegacyVolumeRef === req.volumeRef && req.volumeRef.startsWith('dsm-ws-')
        const managedOk = volLabels['dsmatrix.managed'] === '1'
          || (isMigratingVerifiedLegacyVolume && volLabels['dsmatrix.managed'] === undefined)
        const tenantOk = volLabels['dsmatrix.tenant_id'] === req.tenantId
          || (isMigratingVerifiedLegacyVolume && volLabels['dsmatrix.tenant_id'] === undefined)
        const workspaceOk = volLabels['dsmatrix.workspace_id'] === req.workspaceId
        if (!managedOk || !tenantOk || !workspaceOk) {
          throw new Error(`Refusing to mount existing Docker volume "${req.volumeRef}": ownership label mismatch`)
        }
        needsLegacyVolumeUidReconcile = volLabels[WORKSPACE_VOLUME_UID_LABEL] !== WORKSPACE_TARGET_UID
      }
      const quotaMi = Math.max(64, Math.ceil(req.diskQuotaBytes / (1024 * 1024)))
      const portKey = `${String(containerPort)}/tcp`
      const enableVnc = req.enableVnc === true
      const vncPort = enableVnc ? (req.vncPort ?? 6080) : 6080
      const vncPortKey = `${String(vncPort)}/tcp`
      const exposedPorts: Record<string, Record<string, never>> = { [portKey]: {} }
      const portBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {
        [portKey]: [{ HostIp: effectiveBindHost, HostPort: '' }],
      }
      if (enableVnc) {
        exposedPorts[vncPortKey] = {}
        portBindings[vncPortKey] = [{ HostIp: effectiveBindHost, HostPort: '' }]
      }
      let volumeCreated = false
      try {
        if (!volumeExistedBefore) {
          const volCreatePayload: Record<string, unknown> = {
            Name: req.volumeRef,
            ...(volumeDriver !== undefined ? { Driver: volumeDriver } : {}),
            ...(diskQuotaEnforced && volumeSizeOption !== undefined ? { DriverOpts: { [volumeSizeOption]: `${String(quotaMi)}M` } } : {}),
            Labels: {
              'dsmatrix.managed': '1',
              'dsmatrix.tenant_id': req.tenantId,
              'dsmatrix.user_id': req.userId,
              'dsmatrix.workspace_id': req.workspaceId,
              'dsmatrix.disk_quota_bytes': String(req.diskQuotaBytes),
              'dsmatrix.disk_quota_enforced': diskQuotaEnforced ? '1' : '0',
              [WORKSPACE_VOLUME_UID_LABEL]: WORKSPACE_TARGET_UID,
            },
          }
          const volRes = await dockerRequest('POST', '/volumes/create', volCreatePayload, signal)
          if (volRes.status !== 200 && volRes.status !== 201) {
            throw new Error(`Docker volume create failed (${String(volRes.status)}): ${volRes.body}`)
          }
          volumeCreated = true
        } else if (needsLegacyVolumeUidReconcile) {
          const reconcileKey = `${req.volumeRef}::${req.image}`
          if (!reconciledVolumeKeys.has(reconcileKey)) {
            await reconcileLegacyVolumeOwnership(req, effectiveRuntime, signal)
            reconciledVolumeKeys.add(reconcileKey)
          }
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
            Runtime: effectiveRuntime,
            NetworkMode: execNetwork,
            ...(() => {
              const rawServerUrl = req.env?.['DSMATRIX_SERVER_URL']
              if (typeof rawServerUrl !== 'string' || rawServerUrl.trim() === '') return {}
              try {
                if (new URL(rawServerUrl.trim()).hostname.toLowerCase() === 'host.docker.internal') {
                  return { ExtraHosts: ['host.docker.internal:host-gateway'] }
                }
              } catch (_invalidServerUrl) {
                // Invalid server URL does not receive host-gateway mapping.
              }
              return {}
            })(),
            Binds: [`${req.volumeRef}:/data/workspace`],
            NanoCpus: Math.round(req.cpus * 1e9),
            Memory: req.memoryLimitBytes,
            MemorySwap: req.memoryLimitBytes,
            ...(enableVnc ? { ShmSize: req.shmSizeBytes ?? 512 * 1024 * 1024 } : {}),
            ...(storageOptSize ? { StorageOpt: { size: `${String(quotaMi)}M` } } : {}),
            PidsLimit: req.pidsLimit,
            SecurityOpt: ['no-new-privileges:true'],
            CapDrop: ['ALL'],
            PortBindings: portBindings,
          },
        }, signal)
        if (createRes.status !== 201) {
          throw new Error(`Docker container create failed (${String(createRes.status)}): ${createRes.body}`)
        }
        const startRes = await dockerRequest('POST', `/containers/${encodeURIComponent(name)}/start`, undefined, signal)
        if (startRes.status !== 204 && startRes.status !== 304) {
          throw new Error(`Docker container start failed (${String(startRes.status)}): ${startRes.body}`)
        }
        const inspectAfter = await dockerRequest('GET', `/containers/${encodeURIComponent(name)}/json`, undefined, signal)
        const status = extractContainerStatus(req.workspaceId, parseJsonObject(inspectAfter.body), req.volumeRef, enableVnc ? vncPort : undefined)
        if (status.internalEndpoint === undefined) {
          throw new Error('Docker container started without mapped port')
        }
        await waitUntilReady(name, status.internalEndpoint, signal)
        return { ...status, startedAt: Date.now() }
      } catch (err) {
        await dockerRequest('DELETE', `/containers/${encodeURIComponent(name)}?force=true`).catch(() => undefined)
        if (volumeCreated) {
          await deleteDockerVolumeWithRetry(req.volumeRef).catch(() => undefined)
        } else if (!volumeExistedBefore) {
          const orphanCheck = await dockerRequest('GET', `/volumes/${encodeURIComponent(req.volumeRef)}`).catch(() => undefined)
          if (orphanCheck !== undefined && orphanCheck.status === 200) {
            const orphanData = parseJsonObject(orphanCheck.body)
            const orphanLabels = orphanData['Labels'] !== null && typeof orphanData['Labels'] === 'object' && !Array.isArray(orphanData['Labels'])
              ? orphanData['Labels'] as Record<string, unknown>
              : {}
            if (
              orphanLabels['dsmatrix.managed'] === '1'
              && orphanLabels['dsmatrix.tenant_id'] === req.tenantId
              && orphanLabels['dsmatrix.workspace_id'] === req.workspaceId
            ) {
              await deleteDockerVolumeWithRetry(req.volumeRef).catch(() => undefined)
            }
          }
        }
        throw err
      }
    },

    async stop(workspaceId: string): Promise<WorkspaceRuntimeStatus> {
      if (!WORKSPACE_ID_RE.test(workspaceId)) {
        throw new Error(`Invalid workspaceId: ${workspaceId}`)
      }
      const name = dockerContainerNameFor(workspaceId)
      let res = await dockerRequest('POST', `/containers/${encodeURIComponent(name)}/stop?t=10`)
      if (res.status === 404) {
        const legacyName = legacyContainerNameFor(workspaceId)
        if (legacyName !== name) {
          res = await dockerRequest('POST', `/containers/${encodeURIComponent(legacyName)}/stop?t=10`)
        }
      }
      if (res.status !== 204 && res.status !== 304 && res.status !== 404) {
        throw new Error(`Docker stop failed (${String(res.status)}): ${res.body}`)
      }
      return { workspaceId, status: 'sleeping', volumeRef: defaultWorkspaceVolumeRef(workspaceId) }
    },

    async remove(workspaceId: string, opts?: { removeVolume?: boolean; volumeRef?: string }): Promise<void> {
      if (!WORKSPACE_ID_RE.test(workspaceId)) {
        throw new Error(`Invalid workspaceId: ${workspaceId}`)
      }
      const name = dockerContainerNameFor(workspaceId)
      const legacyName = legacyContainerNameFor(workspaceId)
      let targetVolumeRef = opts?.volumeRef
      if (opts?.removeVolume === true && targetVolumeRef === undefined) {
        let insp = await dockerRequest('GET', `/containers/${encodeURIComponent(name)}/json`)
        if (insp.status === 404 && legacyName !== name) {
          insp = await dockerRequest('GET', `/containers/${encodeURIComponent(legacyName)}/json`)
        }
        if (insp.status === 200) {
          const parsed = parseJsonObject(insp.body)
          const labels = parsed['Config'] !== null && typeof parsed['Config'] === 'object'
            ? (parsed['Config'] as Record<string, unknown>)['Labels']
            : undefined
          if (labels !== null && typeof labels === 'object' && typeof (labels as Record<string, unknown>)['dsmatrix.volume_ref'] === 'string') {
            targetVolumeRef = String((labels as Record<string, unknown>)['dsmatrix.volume_ref'])
          }
        }
      }
      let res = await dockerRequest('DELETE', `/containers/${encodeURIComponent(name)}?force=true`)
      if (res.status === 404 && legacyName !== name) {
        res = await dockerRequest('DELETE', `/containers/${encodeURIComponent(legacyName)}?force=true`)
      }
      if (res.status !== 204 && res.status !== 404) {
        throw new Error(`Docker remove failed (${String(res.status)}): ${res.body}`)
      }
      if (opts?.removeVolume === true && targetVolumeRef !== undefined && VOLUME_REF_RE.test(targetVolumeRef)) {
        const volInspect = await dockerRequest('GET', `/volumes/${encodeURIComponent(targetVolumeRef)}`)
        if (volInspect.status === 404) {
          clearReconciledVolumeKeys(targetVolumeRef)
          return
        }
        if (volInspect.status !== 200) {
          throw new Error(`Docker volume inspect failed (${String(volInspect.status)}): ${volInspect.body}`)
        }
        const volData = parseJsonObject(volInspect.body)
        const volLabels = volData['Labels'] !== null && typeof volData['Labels'] === 'object'
          ? volData['Labels'] as Record<string, unknown>
          : {}
        const isLegacyVolume = targetVolumeRef.startsWith('dsm-ws-')
        const managedOk = isLegacyVolume
          ? (volLabels['dsmatrix.managed'] === undefined || volLabels['dsmatrix.managed'] === '1')
          : volLabels['dsmatrix.managed'] === '1'
        if (!managedOk || volLabels['dsmatrix.workspace_id'] !== workspaceId) {
          throw new Error(`Refusing to delete volume "${targetVolumeRef}": ownership label mismatch`)
        }
        await deleteDockerVolumeWithRetry(targetVolumeRef)
        clearReconciledVolumeKeys(targetVolumeRef)
      }
    },

    async status(workspaceId: string): Promise<WorkspaceRuntimeStatus | null> {
      if (!WORKSPACE_ID_RE.test(workspaceId)) {
        throw new Error(`Invalid workspaceId: ${workspaceId}`)
      }
      const name = dockerContainerNameFor(workspaceId)
      let res = await dockerRequest('GET', `/containers/${encodeURIComponent(name)}/json`)
      if (res.status === 404) {
        const legacyName = legacyContainerNameFor(workspaceId)
        if (legacyName !== name) {
          res = await dockerRequest('GET', `/containers/${encodeURIComponent(legacyName)}/json`)
        }
      }
      if (res.status === 404) return null
      if (res.status !== 200) {
        throw new Error(`Docker inspect failed (${String(res.status)}): ${res.body}`)
      }
      return extractContainerStatus(workspaceId, parseJsonObject(res.body), defaultWorkspaceVolumeRef(workspaceId))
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
        if (labels['dsmatrix.helper'] !== undefined) continue
        const wsId = typeof labels['dsmatrix.workspace_id'] === 'string' ? labels['dsmatrix.workspace_id'] : undefined
        if (wsId === undefined) continue
        const volRef = typeof labels['dsmatrix.volume_ref'] === 'string'
          ? labels['dsmatrix.volume_ref']
          : defaultWorkspaceVolumeRef(wsId)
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
        const tenantId = typeof labels['dsmatrix.tenant_id'] === 'string' && labels['dsmatrix.tenant_id'] !== ''
          ? labels['dsmatrix.tenant_id']
          : undefined
        const createdAt = typeof rec['Created'] === 'number' && Number.isFinite(rec['Created'])
          ? rec['Created'] * 1000
          : undefined
        out.push({
          workspaceId: wsId,
          status: running ? 'running' : 'sleeping',
          ...(typeof rec['Id'] === 'string' ? { containerId: rec['Id'] } : {}),
          ...(internalEndpoint !== undefined ? { internalEndpoint } : {}),
          ...(vncInternalEndpoint !== undefined ? { vncInternalEndpoint } : {}),
          ...(tenantId !== undefined ? { tenantId } : {}),
          ...(createdAt !== undefined ? { createdAt } : {}),
          volumeRef: volRef,
        })
      }
      return out
    },

    async listVolumes(): Promise<WorkspaceVolumeInfo[]> {
      const filters = encodeURIComponent(JSON.stringify({ label: ['dsmatrix.managed=1'] }))
      const res = await dockerRequest('GET', `/volumes?filters=${filters}`)
      if (res.status !== 200) {
        throw new Error(`Docker volume list failed (${String(res.status)}): ${res.body}`)
      }
      const parsed = parseJsonObject(res.body)
      const vols = Array.isArray(parsed['Volumes']) ? parsed['Volumes'] : []
      const out: WorkspaceVolumeInfo[] = []
      for (const raw of vols) {
        if (raw === null || typeof raw !== 'object') continue
        const rec = raw as Record<string, unknown>
        const volumeRef = typeof rec['Name'] === 'string' ? rec['Name'] : ''
        if (!VOLUME_REF_RE.test(volumeRef)) continue
        const labels = rec['Labels'] !== null && typeof rec['Labels'] === 'object'
          ? rec['Labels'] as Record<string, unknown>
          : {}
        const createdMs = typeof rec['CreatedAt'] === 'string' ? Date.parse(rec['CreatedAt']) : Number.NaN
        out.push({
          volumeRef,
          ...(typeof labels['dsmatrix.workspace_id'] === 'string' && labels['dsmatrix.workspace_id'] !== '' ? { workspaceId: labels['dsmatrix.workspace_id'] } : {}),
          ...(typeof labels['dsmatrix.tenant_id'] === 'string' && labels['dsmatrix.tenant_id'] !== '' ? { tenantId: labels['dsmatrix.tenant_id'] } : {}),
          ...(typeof labels['dsmatrix.user_id'] === 'string' && labels['dsmatrix.user_id'] !== '' ? { userId: labels['dsmatrix.user_id'] } : {}),
          ...(Number.isFinite(createdMs) ? { createdAt: createdMs } : {}),
        })
      }
      return out
    },

    async removeVolume(volumeRef: string, expectedWorkspaceId?: string, expectedTenantId?: string): Promise<void> {
      if (!VOLUME_REF_RE.test(volumeRef)) {
        throw new Error(`Invalid volumeRef: ${volumeRef}`)
      }
      const volInspect = await dockerRequest('GET', `/volumes/${encodeURIComponent(volumeRef)}`)
      if (volInspect.status === 404) {
        clearReconciledVolumeKeys(volumeRef)
        return
      }
      if (volInspect.status !== 200) {
        throw new Error(`Docker volume inspect failed (${String(volInspect.status)}): ${volInspect.body}`)
      }
      const volData = parseJsonObject(volInspect.body)
      const volLabels = volData['Labels'] !== null && typeof volData['Labels'] === 'object'
        ? volData['Labels'] as Record<string, unknown>
        : {}
      if (volLabels['dsmatrix.managed'] !== '1') {
        throw new Error(`Refusing to delete volume "${volumeRef}": missing managed label`)
      }
      if (expectedWorkspaceId !== undefined && volLabels['dsmatrix.workspace_id'] !== expectedWorkspaceId) {
        throw new Error(`Refusing to delete volume "${volumeRef}": ownership label mismatch`)
      }
      if (expectedTenantId !== undefined && volLabels['dsmatrix.tenant_id'] !== expectedTenantId) {
        throw new Error(`Refusing to delete volume "${volumeRef}": tenant label mismatch`)
      }
      await deleteDockerVolumeWithRetry(volumeRef)
      clearReconciledVolumeKeys(volumeRef)
    },
  }
}
