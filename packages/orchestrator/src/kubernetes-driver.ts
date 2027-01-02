/**
 * Zero-dependency Kubernetes Core v1 REST API driver for `@dsmatrix/orchestrator`.
 *
 * Manages per-user workspace Pods and PersistentVolumeClaims in a dedicated
 * execution namespace (paired with `deploy/k8s/network-policy.yaml` and
 * `deploy/k8s/resource-quota.yaml`):
 * - `ensure`: idempotently ensures PVC (with `diskQuotaBytes`), creates a hardened
 *   Pod (`automountServiceAccountToken: false`, `runAsNonRoot`, `drop ALL`,
 *   `RuntimeDefault` seccomp, optional `gvisor` `runtimeClassName`, memory `/dev/shm`
 *   for virtual desktops), waits for `podIP`, and probes readiness.
 * - `stop`: deletes the Pod while retaining the PVC (Scale-to-Zero sleep).
 * - `remove`: deletes the Pod and optionally deletes the PVC.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import {
  ALLOWED_RUNTIMES,
  VOLUME_REF_RE,
  WORKSPACE_ID_RE,
  buildAllowlistedEnvList,
  computeSpecHash,
  defaultWorkspaceVolumeRef,
  isOwnedK8sPod,
  stripWorkspaceIdPrefix,
  validateRuntimeClass,
  waitForEndpointReady,
} from './driver-common.ts'
import type {
  ContainerRuntimeDriver,
  ContainerRuntimeName,
  EnsureWorkspaceRequest,
  WorkspaceRuntimeStatus,
  WorkspaceVolumeInfo,
} from './types.ts'

export interface KubernetesDriverOptions {
  apiBaseUrl?: string
  namespace?: string
  bearerToken?: string
  tokenFile?: string
  caFile?: string
  storageClassName?: string
  runtimeClassName?: string
  allowedRuntimeClasses?: readonly string[]
  workspaceServiceAccount?: string
  containerRuntime?: ContainerRuntimeName
  containerPort?: number
  readyTimeoutMs?: number
  healthCheckPath?: string
  probeReady?: (internalEndpoint: string, signal?: AbortSignal) => Promise<boolean>
}

interface K8sResponse {
  status: number
  body: string
}

const DEFAULT_TOKEN_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/token'
const DEFAULT_CA_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt'
const DEFAULT_NAMESPACE = 'dsmatrix-workspaces'
const MANAGED_LABEL = 'app.kubernetes.io/managed-by'
const MANAGED_VALUE = 'dsmatrix-orchestrator'
const COMPONENT_LABEL = 'app.kubernetes.io/component'
const COMPONENT_VALUE = 'workspace'
const WS_ID_LABEL = 'dsmatrix.app/workspace-id'
const VOL_REF_LABEL = 'dsmatrix.app/volume-ref'
const SPEC_HASH_LABEL = 'dsmatrix.app/spec-hash'
const VNC_PORT_ANNOTATION = 'dsmatrix.app/vnc-port'
const TENANT_ID_ANNOTATION = 'dsmatrix.app/tenant-id'
const USER_ID_ANNOTATION = 'dsmatrix.app/user-id'

function toDns1123Name(prefix: string, raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]+/gu, '-').replace(/^-+|-+$/gu, '')
  const base = `${prefix}${cleaned || 'ws'}`
  if (base.length <= 63 && /^[a-z0-9][a-z0-9-]*[a-z0-9]$|^[a-z0-9]$/u.test(base)) {
    return base
  }
  const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8)
  const head = base.slice(0, 63 - 9).replace(/-+$/u, '')
  return `${head}-${hash}`
}

export function k8sPodNameFor(workspaceId: string): string {
  return toDns1123Name('dsmatrix-workspace-', stripWorkspaceIdPrefix(workspaceId))
}

function legacyK8sPodNameFor(workspaceId: string): string {
  return toDns1123Name('dsm-ws-', workspaceId)
}

export function k8sPvcNameFor(volumeRef: string): string {
  if (volumeRef.startsWith('dsmatrix-workspace-')) {
    return toDns1123Name('dsmatrix-workspace-pvc-', volumeRef.slice('dsmatrix-workspace-'.length))
  }
  // Keep legacy PVC name mapping intact for existing `dsm-ws-*` volume references.
  return toDns1123Name('dsm-pvc-', volumeRef)
}

function parseJsonObject(raw: string): Record<string, unknown> {
  if (raw.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return {}
  } catch (_malformedK8sJson) {
    // Non-JSON API server responses fall back to empty object for status handling.
    return {}
  }
}

function formatEndpoint(host: string, port: number): string {
  const needsBrackets = host.includes(':') && !host.startsWith('[')
  return `http://${needsBrackets ? `[${host}]` : host}:${String(port)}`
}

function extractPodReadiness(pod: Record<string, unknown>): 'ready' | 'not_ready' | 'unknown' {
  const statusObj = pod['status'] !== null && typeof pod['status'] === 'object'
    ? pod['status'] as Record<string, unknown>
    : {}
  const conditions = statusObj['conditions']
  if (!Array.isArray(conditions)) return 'unknown'
  for (const cond of conditions) {
    if (cond !== null && typeof cond === 'object' && (cond as Record<string, unknown>)['type'] === 'Ready') {
      return (cond as Record<string, unknown>)['status'] === 'True' ? 'ready' : 'not_ready'
    }
  }
  return 'unknown'
}

function extractPodEndpoints(
  pod: Record<string, unknown>,
  containerPort: number,
): { status: WorkspaceRuntimeStatus['status']; internalEndpoint?: string; vncInternalEndpoint?: string; error?: string; terminal?: boolean } {
  const statusObj = pod['status'] !== null && typeof pod['status'] === 'object'
    ? pod['status'] as Record<string, unknown>
    : {}
  const metadata = pod['metadata'] !== null && typeof pod['metadata'] === 'object'
    ? pod['metadata'] as Record<string, unknown>
    : {}
  const annotations = metadata['annotations'] !== null && typeof metadata['annotations'] === 'object'
    ? metadata['annotations'] as Record<string, unknown>
    : {}
  const phase = typeof statusObj['phase'] === 'string' ? statusObj['phase'] : ''
  const podIp = typeof statusObj['podIP'] === 'string' ? statusObj['podIP'].trim() : ''
  const rawVncPort = typeof annotations[VNC_PORT_ANNOTATION] === 'string' ? annotations[VNC_PORT_ANNOTATION].trim() : ''
  const vncPort = /^\d+$/u.test(rawVncPort) ? Number(rawVncPort) : undefined

  const readiness = extractPodReadiness(pod)
  if (phase === 'Running' && podIp !== '') {
    if (readiness === 'not_ready') {
      return { status: 'starting' }
    }
    return {
      status: 'running',
      internalEndpoint: formatEndpoint(podIp, containerPort),
      ...(vncPort !== undefined ? { vncInternalEndpoint: formatEndpoint(podIp, vncPort) } : {}),
    }
  }
  if (phase === 'Pending' || phase === 'Running') {
    return { status: 'starting' }
  }
  if (phase === 'Failed') {
    const message = typeof statusObj['message'] === 'string' ? statusObj['message'] : 'pod_failed'
    return { status: 'error', error: message, terminal: true }
  }
  if (phase === 'Succeeded') {
    return { status: 'sleeping', terminal: true }
  }
  return { status: 'sleeping' }
}

function resolveInClusterBaseUrl(): string {
  const host = process.env['KUBERNETES_SERVICE_HOST']?.trim() ?? ''
  const port = process.env['KUBERNETES_SERVICE_PORT']?.trim() || '443'
  if (host === '') {
    throw new Error('DSMATRIX_K8S_API_URL or KUBERNETES_SERVICE_HOST is required for kubernetes driver')
  }
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return `https://${formattedHost}:${port}`
}

export function createKubernetesDriver(options: KubernetesDriverOptions = {}): ContainerRuntimeDriver {
  const containerRuntime: ContainerRuntimeName = options.containerRuntime ?? 'runc'
  if (!ALLOWED_RUNTIMES.has(containerRuntime)) {
    throw new Error(`Unsupported DSMATRIX_CONTAINER_RUNTIME: ${String(containerRuntime)}`)
  }
  const namespace = (options.namespace ?? DEFAULT_NAMESPACE).trim()
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(namespace)) {
    throw new Error(`Invalid Kubernetes namespace: ${namespace}`)
  }
  const baseUrl = new URL(options.apiBaseUrl?.trim() || resolveInClusterBaseUrl())
  if (baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') {
    throw new Error(`Unsupported Kubernetes API protocol: ${baseUrl.protocol}`)
  }
  const tokenFile = options.tokenFile ?? DEFAULT_TOKEN_FILE
  const caFile = options.caFile ?? DEFAULT_CA_FILE
  const caCert = options.caFile !== undefined || baseUrl.protocol === 'https:'
    ? (existsSync(caFile) ? readFileSync(caFile) : undefined)
    : undefined
  const storageClassName = options.storageClassName?.trim() || undefined
  const runtimeClassName = options.runtimeClassName?.trim() || (containerRuntime === 'runsc' ? 'gvisor' : undefined)
  const allowedRuntimeClassSet = new Set<string>(
    options.allowedRuntimeClasses !== undefined
      ? options.allowedRuntimeClasses.map((s) => s.trim()).filter(Boolean)
      : (runtimeClassName !== undefined ? [runtimeClassName] : []),
  )
  const workspaceServiceAccount = options.workspaceServiceAccount?.trim() || undefined
  const containerPort = options.containerPort ?? 3080
  const readyTimeoutMs = options.readyTimeoutMs ?? 60_000
  const healthCheckPath = options.healthCheckPath ?? '/'

  const readToken = (): string | undefined => {
    if (options.bearerToken !== undefined) return options.bearerToken
    if (existsSync(tokenFile)) return readFileSync(tokenFile, 'utf8').trim()
    return undefined
  }

  const k8sRequest = (method: string, path: string, payload?: unknown, signal?: AbortSignal): Promise<K8sResponse> => {
    if (signal?.aborted === true) {
      return Promise.reject(new Error(`Kubernetes API request aborted: ${method} ${path}`))
    }
    const target = new URL(path, baseUrl)
    const body = payload === undefined ? undefined : JSON.stringify(payload)
    const token = readToken()
    const headers: Record<string, string> = { accept: 'application/json' }
    if (token !== undefined && token !== '') {
      headers['authorization'] = `Bearer ${token}`
    }
    if (body !== undefined) {
      headers['content-type'] = method === 'PATCH' ? 'application/merge-patch+json' : 'application/json'
      headers['content-length'] = String(Buffer.byteLength(body, 'utf8'))
    }
    const transport = target.protocol === 'https:' ? https : http
    return new Promise((resolveReq, rejectReq) => {
      let settled = false
      const finishResolve = (res: K8sResponse): void => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        resolveReq(res)
      }
      const finishReject = (err: unknown): void => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        rejectReq(err instanceof Error ? err : new Error(String(err)))
      }
      const req = transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port,
          path: target.pathname + target.search,
          method,
          headers,
          ...(target.protocol === 'https:' && caCert !== undefined ? { ca: caCert } : {}),
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
          res.on('error', finishReject)
          res.on('end', () => {
            finishResolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks).toString('utf8') })
          })
        },
      )
      const onAbort = (): void => {
        req.destroy(new Error(`Kubernetes API request aborted: ${method} ${path}`))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      req.setTimeout(20_000, () => {
        req.destroy(new Error(`Kubernetes API request timed out: ${method} ${path}`))
      })
      req.on('error', finishReject)
      if (body !== undefined) req.write(body)
      req.end()
    })
  }

  const nsBase = `/api/v1/namespaces/${encodeURIComponent(namespace)}`

  const abortableSleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolveSleep, rejectSleep) => {
    if (signal?.aborted === true) {
      rejectSleep(new Error('workspace_ensure_aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveSleep()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      rejectSleep(new Error('workspace_ensure_aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })

  const verifyAndBackfillExistingPvc = async (
    pvcName: string,
    existingPvc: Record<string, unknown>,
    req: EnsureWorkspaceRequest,
    signal?: AbortSignal,
  ): Promise<void> => {
    const meta = existingPvc['metadata'] !== null && typeof existingPvc['metadata'] === 'object'
      ? existingPvc['metadata'] as Record<string, unknown>
      : {}
    const labels = meta['labels'] !== null && typeof meta['labels'] === 'object' && !Array.isArray(meta['labels'])
      ? meta['labels'] as Record<string, unknown>
      : {}
    if (labels[MANAGED_LABEL] !== MANAGED_VALUE) {
      throw new Error(`Kubernetes PVC ${pvcName} missing managed label`)
    }
    if (labels[WS_ID_LABEL] !== req.workspaceId) {
      throw new Error(`Kubernetes PVC ${pvcName} workspace label mismatch`)
    }
    const annotations = meta['annotations'] !== null && typeof meta['annotations'] === 'object' && !Array.isArray(meta['annotations'])
      ? meta['annotations'] as Record<string, unknown>
      : {}
    const existingTenantId = typeof annotations[TENANT_ID_ANNOTATION] === 'string' && annotations[TENANT_ID_ANNOTATION] !== ''
      ? annotations[TENANT_ID_ANNOTATION]
      : undefined
    if (existingTenantId !== undefined && existingTenantId !== req.tenantId) {
      throw new Error(`Kubernetes PVC ${pvcName} tenant annotation mismatch`)
    }
    const existingUserId = typeof annotations[USER_ID_ANNOTATION] === 'string' && annotations[USER_ID_ANNOTATION] !== ''
      ? annotations[USER_ID_ANNOTATION]
      : undefined
    if (existingTenantId === undefined || existingUserId === undefined) {
      const patchAnnotations: Record<string, string> = {}
      if (existingTenantId === undefined) patchAnnotations[TENANT_ID_ANNOTATION] = req.tenantId
      if (existingUserId === undefined) patchAnnotations[USER_ID_ANNOTATION] = req.userId
      const patched = await k8sRequest(
        'PATCH',
        `${nsBase}/persistentvolumeclaims/${encodeURIComponent(pvcName)}`,
        { metadata: { annotations: patchAnnotations } },
        signal,
      )
      if (patched.status < 200 || patched.status >= 300) {
        console.warn(`[orchestrator/k8s] failed to backfill PVC annotations for ${pvcName} (${String(patched.status)})`)
      }
    }
  }

  const ensurePvc = async (req: EnsureWorkspaceRequest, signal?: AbortSignal): Promise<{ pvcName: string; created: boolean }> => {
    const pvcName = k8sPvcNameFor(req.volumeRef)
    const existing = await k8sRequest('GET', `${nsBase}/persistentvolumeclaims/${encodeURIComponent(pvcName)}`, undefined, signal)
    if (existing.status === 200) {
      await verifyAndBackfillExistingPvc(pvcName, parseJsonObject(existing.body), req, signal)
      return { pvcName, created: false }
    }
    if (existing.status !== 404) {
      throw new Error(`Kubernetes PVC inspect failed (${String(existing.status)}): ${existing.body}`)
    }
    const sizeMi = Math.max(64, Math.ceil(req.diskQuotaBytes / (1024 * 1024)))
    const pvcManifest = {
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: {
        name: pvcName,
        namespace,
        labels: {
          [MANAGED_LABEL]: MANAGED_VALUE,
          [COMPONENT_LABEL]: COMPONENT_VALUE,
          [WS_ID_LABEL]: req.workspaceId,
          [VOL_REF_LABEL]: req.volumeRef,
        },
        annotations: {
          [TENANT_ID_ANNOTATION]: req.tenantId,
          [USER_ID_ANNOTATION]: req.userId,
        },
      },
      spec: {
        accessModes: ['ReadWriteOnce'],
        ...(storageClassName !== undefined ? { storageClassName } : {}),
        resources: {
          requests: {
            storage: `${String(sizeMi)}Mi`,
          },
        },
      },
    }
    const created = await k8sRequest('POST', `${nsBase}/persistentvolumeclaims`, pvcManifest, signal)
    if (created.status === 409) {
      const recheck = await k8sRequest('GET', `${nsBase}/persistentvolumeclaims/${encodeURIComponent(pvcName)}`, undefined, signal)
      if (recheck.status !== 200) {
        throw new Error(`Kubernetes PVC conflict recheck failed (${String(recheck.status)}): ${recheck.body}`)
      }
      await verifyAndBackfillExistingPvc(pvcName, parseJsonObject(recheck.body), req, signal)
      return { pvcName, created: false }
    }
    if (created.status !== 200 && created.status !== 201) {
      throw new Error(`Kubernetes PVC create failed (${String(created.status)}): ${created.body}`)
    }
    return { pvcName, created: true }
  }

  const deletePodAndWait = async (podName: string, signal?: AbortSignal): Promise<void> => {
    const del = await k8sRequest('DELETE', `${nsBase}/pods/${encodeURIComponent(podName)}`, {
      apiVersion: 'v1',
      kind: 'DeleteOptions',
      gracePeriodSeconds: 10,
    }, signal)
    if (del.status === 404) return
    if (del.status < 200 || del.status >= 300) {
      throw new Error(`Kubernetes Pod delete failed (${String(del.status)}): ${del.body}`)
    }
    const deadline = Date.now() + Math.min(readyTimeoutMs, 30_000)
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('workspace_delete_aborted')
      const check = await k8sRequest('GET', `${nsBase}/pods/${encodeURIComponent(podName)}`, undefined, signal)
      if (check.status === 404) return
      await abortableSleep(250, signal)
    }
    throw new Error(`workspace_pod_delete_timeout:${podName}`)
  }

  const hasReadinessProbe = (pod: Record<string, unknown>): boolean => {
    const spec = pod['spec'] !== null && typeof pod['spec'] === 'object'
      ? pod['spec'] as Record<string, unknown>
      : {}
    const containers = spec['containers']
    if (!Array.isArray(containers)) return false
    return containers.some((c) => c !== null && typeof c === 'object' && (c as Record<string, unknown>)['readinessProbe'] !== undefined)
  }

  const waitForPodRunning = async (
    podName: string,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<{ pod: Record<string, unknown>; kubeletReady: boolean }> => {
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('workspace_ensure_aborted')
      const res = await k8sRequest('GET', `${nsBase}/pods/${encodeURIComponent(podName)}`, undefined, signal)
      if (res.status !== 200) {
        throw new Error(`Kubernetes Pod inspect failed (${String(res.status)}): ${res.body}`)
      }
      const pod = parseJsonObject(res.body)
      const statusObj = pod['status'] !== null && typeof pod['status'] === 'object'
        ? pod['status'] as Record<string, unknown>
        : {}
      const phase = typeof statusObj['phase'] === 'string' ? statusObj['phase'] : ''
      const podIp = typeof statusObj['podIP'] === 'string' ? statusObj['podIP'].trim() : ''
      if (phase === 'Running' && podIp !== '') {
        const readiness = extractPodReadiness(pod)
        if (readiness === 'ready') return { pod, kubeletReady: true }
        if (readiness === 'unknown' && !hasReadinessProbe(pod)) return { pod, kubeletReady: false }
      }
      if (phase === 'Failed') {
        const message = typeof statusObj['message'] === 'string' ? statusObj['message'] : 'pod_failed'
        throw new Error(`workspace_pod_failed:${message}`)
      }
      if (phase === 'Succeeded') {
        throw new Error('workspace_pod_failed:pod_exited_before_ready')
      }
      await abortableSleep(250, signal)
    }
    throw new Error(`workspace_pod_start_timeout:${podName}`)
  }

  const buildPodManifest = (
    req: EnsureWorkspaceRequest,
    podName: string,
    pvcName: string,
    specHash: string,
    effectiveRuntimeClass: string | undefined,
  ) => {
    const enableVnc = req.enableVnc === true
    const vncPort = req.vncPort ?? 6080
    const shmBytes = req.shmSizeBytes ?? 512 * 1024 * 1024
    const shmMi = Math.max(64, Math.ceil(shmBytes / (1024 * 1024)))
    const cpuMillis = Math.max(100, Math.round(req.cpus * 1000))
    const memMi = Math.max(128, Math.ceil(req.memoryLimitBytes / (1024 * 1024)))

    const fixedEnvNames = new Set([
      'DSMATRIX_WORKSPACE_ID',
      'DSMATRIX_PUBLIC_URL',
      'DSMATRIX_TRUSTED_HOST',
      'DSMATRIX_WEB_PORT',
      'DSMATRIX_WEB_DATA_DIR',
      'DSH_TELEMETRY_DISABLED',
    ])
    const envVars: Array<{ name: string; value: string }> = []
    for (const [name, value] of buildAllowlistedEnvList(req.env, fixedEnvNames)) {
      envVars.push({ name, value })
    }
    // Fixed driver-controlled variables appended last so callers cannot override them
    // and env names match packages/runner/src/cli.ts + docker-driver.ts verbatim.
    envVars.push(
      { name: 'DSMATRIX_WORKSPACE_ID', value: req.workspaceId },
      { name: 'DSMATRIX_PUBLIC_URL', value: req.publicUrl },
      { name: 'DSMATRIX_TRUSTED_HOST', value: req.trustedHost },
      { name: 'DSMATRIX_WEB_PORT', value: String(containerPort) },
      { name: 'DSMATRIX_WEB_DATA_DIR', value: '/data/workspace' },
      { name: 'DSH_TELEMETRY_DISABLED', value: '1' },
    )

    const ports: Array<{ name: string; containerPort: number; protocol: 'TCP' }> = [
      { name: 'web', containerPort, protocol: 'TCP' },
    ]
    const volumeMounts: Array<{ name: string; mountPath: string }> = [
      { name: 'workspace-data', mountPath: '/data/workspace' },
    ]
    const volumes: Array<Record<string, unknown>> = [
      {
        name: 'workspace-data',
        persistentVolumeClaim: { claimName: pvcName },
      },
    ]
    if (enableVnc) {
      ports.push({ name: 'vnc', containerPort: vncPort, protocol: 'TCP' })
      volumeMounts.push({ name: 'dshm', mountPath: '/dev/shm' })
      volumes.push({
        name: 'dshm',
        emptyDir: { medium: 'Memory', sizeLimit: `${String(shmMi)}Mi` },
      })
    }

    return {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: podName,
        namespace,
        labels: {
          [MANAGED_LABEL]: MANAGED_VALUE,
          [COMPONENT_LABEL]: COMPONENT_VALUE,
          [WS_ID_LABEL]: req.workspaceId,
          [VOL_REF_LABEL]: req.volumeRef,
          [SPEC_HASH_LABEL]: specHash,
        },
        annotations: {
          [TENANT_ID_ANNOTATION]: req.tenantId,
          [USER_ID_ANNOTATION]: req.userId,
          ...(enableVnc ? { [VNC_PORT_ANNOTATION]: String(vncPort) } : {}),
        },
      },
      spec: {
        automountServiceAccountToken: false,
        restartPolicy: 'Never',
        ...(workspaceServiceAccount !== undefined ? { serviceAccountName: workspaceServiceAccount } : {}),
        ...(effectiveRuntimeClass !== undefined ? { runtimeClassName: effectiveRuntimeClass } : {}),
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 10001,
          runAsGroup: 10001,
          fsGroup: 10001,
          seccompProfile: { type: 'RuntimeDefault' },
        },
        containers: [
          {
            name: 'workspace',
            image: req.image,
            imagePullPolicy: 'IfNotPresent',
            env: envVars,
            ports,
            readinessProbe: {
              tcpSocket: { port: containerPort },
              initialDelaySeconds: 1,
              periodSeconds: 2,
              timeoutSeconds: 2,
              failureThreshold: 30,
            },
            resources: {
              requests: {
                cpu: `${String(Math.min(cpuMillis, 500))}m`,
                memory: `${String(Math.min(memMi, 512))}Mi`,
                'ephemeral-storage': '256Mi',
              },
              limits: {
                cpu: `${String(cpuMillis)}m`,
                memory: `${String(memMi)}Mi`,
                'ephemeral-storage': '2Gi',
              },
            },
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: { drop: ['ALL'] },
            },
            volumeMounts,
          },
        ],
        volumes,
      },
    }
  }

  return {
    capabilities: {
      driver: 'kubernetes',
      diskQuotaEnforced: true,
    },
    async ensure(req: EnsureWorkspaceRequest, signal?: AbortSignal): Promise<WorkspaceRuntimeStatus> {
      if (!WORKSPACE_ID_RE.test(req.workspaceId)) {
        throw new Error(`Invalid workspaceId: ${req.workspaceId}`)
      }
      if (!VOLUME_REF_RE.test(req.volumeRef)) {
        throw new Error(`Invalid volumeRef: ${req.volumeRef}`)
      }
      const requestedRuntimeClass = validateRuntimeClass(req.runtimeClass, allowedRuntimeClassSet)
      const effectiveRuntimeClass = requestedRuntimeClass ?? runtimeClassName
      const podName = k8sPodNameFor(req.workspaceId)
      const legacyPodName = legacyK8sPodNameFor(req.workspaceId)
      const specHash = computeSpecHash(
        req,
        containerRuntime,
        `k8s:${namespace}:${effectiveRuntimeClass ?? 'default'}`,
        undefined,
        effectiveRuntimeClass ?? 'default',
      )
      const pvc = await ensurePvc(req, signal)
      const pvcName = pvc.pvcName

      let shouldCreate = false
      let podCreated = false
      let runningPod: Record<string, unknown>
      let kubeletReady: boolean
      try {
        const inspectRes = await k8sRequest('GET', `${nsBase}/pods/${encodeURIComponent(podName)}`, undefined, signal)
        if (inspectRes.status === 404) {
          if (legacyPodName !== podName) {
            const legacyInspect = await k8sRequest('GET', `${nsBase}/pods/${encodeURIComponent(legacyPodName)}`, undefined, signal)
            if (legacyInspect.status === 200 && isOwnedK8sPod(parseJsonObject(legacyInspect.body), req.workspaceId, req.tenantId)) {
              await deletePodAndWait(legacyPodName, signal)
            }
          }
          shouldCreate = true
        } else if (inspectRes.status === 200) {
          const existingPod = parseJsonObject(inspectRes.body)
          if (!isOwnedK8sPod(existingPod, req.workspaceId, req.tenantId)) {
            throw new Error(`Refusing to reuse or replace Kubernetes Pod ${podName}: ownership label mismatch`)
          }
          const meta = existingPod['metadata'] !== null && typeof existingPod['metadata'] === 'object'
            ? existingPod['metadata'] as Record<string, unknown>
            : {}
          const labels = meta['labels'] !== null && typeof meta['labels'] === 'object'
            ? meta['labels'] as Record<string, unknown>
            : {}
          const existingHash = typeof labels[SPEC_HASH_LABEL] === 'string' ? labels[SPEC_HASH_LABEL] : ''
          const endpoints = extractPodEndpoints(existingPod, containerPort)
          if (existingHash !== specHash || endpoints.status === 'error' || endpoints.status === 'sleeping') {
            await deletePodAndWait(podName, signal)
            shouldCreate = true
          }
        } else {
          throw new Error(`Kubernetes Pod inspect failed (${String(inspectRes.status)}): ${inspectRes.body}`)
        }

        const readyDeadline = Date.now() + readyTimeoutMs
        if (shouldCreate) {
          const manifest = buildPodManifest(req, podName, pvcName, specHash, effectiveRuntimeClass)
          const createRes = await k8sRequest('POST', `${nsBase}/pods`, manifest, signal)
          if (createRes.status !== 200 && createRes.status !== 201) {
            throw new Error(`Kubernetes Pod create failed (${String(createRes.status)}): ${createRes.body}`)
          }
          podCreated = true
        }
        const waited = await waitForPodRunning(podName, readyDeadline, signal)
        runningPod = waited.pod
        kubeletReady = waited.kubeletReady
        const endpoints = extractPodEndpoints(runningPod, containerPort)
        if (endpoints.internalEndpoint === undefined) {
          throw new Error(`workspace_endpoint_missing:${podName}`)
        }
        if (!kubeletReady || options.probeReady !== undefined) {
          const remainingMs = Math.max(1_000, readyDeadline - Date.now())
          await waitForEndpointReady(endpoints.internalEndpoint, healthCheckPath, remainingMs, options.probeReady, signal, req.trustedHost)
        }
      } catch (startErr) {
        const errMsg = startErr instanceof Error ? startErr.message : String(startErr)
        const shouldCleanupExistingPod = !shouldCreate
          && (errMsg.startsWith('workspace_pod_failed:') || errMsg.startsWith('workspace_pod_start_timeout:') || errMsg.startsWith('workspace_ready_timeout:'))
        if (podCreated || shouldCleanupExistingPod) {
          await deletePodAndWait(podName).catch(() => undefined)
        } else if (shouldCreate) {
          const maybePod = await k8sRequest('GET', `${nsBase}/pods/${encodeURIComponent(podName)}`).catch(() => undefined)
          if (maybePod !== undefined && maybePod.status === 200 && isOwnedK8sPod(parseJsonObject(maybePod.body), req.workspaceId, req.tenantId)) {
            await deletePodAndWait(podName).catch(() => undefined)
          }
        }
        if (pvc.created) {
          await k8sRequest('DELETE', `${nsBase}/persistentvolumeclaims/${encodeURIComponent(pvcName)}`).catch(() => undefined)
        }
        throw startErr
      }
      const endpoints = extractPodEndpoints(runningPod, containerPort)
      const meta = runningPod['metadata'] !== null && typeof runningPod['metadata'] === 'object'
        ? runningPod['metadata'] as Record<string, unknown>
        : {}
      return {
        workspaceId: req.workspaceId,
        status: 'running',
        containerId: typeof meta['uid'] === 'string' ? meta['uid'] : podName,
        internalEndpoint: endpoints.internalEndpoint,
        ...(endpoints.vncInternalEndpoint !== undefined ? { vncInternalEndpoint: endpoints.vncInternalEndpoint } : {}),
        volumeRef: req.volumeRef,
        startedAt: Date.now(),
      }
    },

    async stop(workspaceId: string): Promise<WorkspaceRuntimeStatus> {
      let targetPodName = k8sPodNameFor(workspaceId)
      let inspectRes = await k8sRequest('GET', `${nsBase}/pods/${encodeURIComponent(targetPodName)}`)
      if (inspectRes.status === 404) {
        const legacyPodName = legacyK8sPodNameFor(workspaceId)
        if (legacyPodName !== targetPodName) {
          const legacyRes = await k8sRequest('GET', `${nsBase}/pods/${encodeURIComponent(legacyPodName)}`)
          if (legacyRes.status !== 404) {
            targetPodName = legacyPodName
            inspectRes = legacyRes
          }
        }
      }
      let volumeRef = defaultWorkspaceVolumeRef(workspaceId)
      if (inspectRes.status === 200) {
        const pod = parseJsonObject(inspectRes.body)
        if (!isOwnedK8sPod(pod, workspaceId)) {
          throw new Error(`Refusing to stop Kubernetes Pod ${targetPodName}: ownership label mismatch`)
        }
        const meta = pod['metadata'] !== null && typeof pod['metadata'] === 'object'
          ? pod['metadata'] as Record<string, unknown>
          : {}
        const labels = meta['labels'] !== null && typeof meta['labels'] === 'object'
          ? meta['labels'] as Record<string, unknown>
          : {}
        if (typeof labels[VOL_REF_LABEL] === 'string' && labels[VOL_REF_LABEL] !== '') {
          volumeRef = labels[VOL_REF_LABEL]
        }
        await deletePodAndWait(targetPodName)
      } else if (inspectRes.status !== 404) {
        throw new Error(`Kubernetes Pod stop inspect failed (${String(inspectRes.status)}): ${inspectRes.body}`)
      }
      return { workspaceId, status: 'sleeping', volumeRef }
    },

    async remove(workspaceId: string, opts?: { removeVolume?: boolean; volumeRef?: string }): Promise<void> {
      let targetPodName = k8sPodNameFor(workspaceId)
      let volumeRef = opts?.volumeRef
      let inspectRes = await k8sRequest('GET', `${nsBase}/pods/${encodeURIComponent(targetPodName)}`)
      if (inspectRes.status === 404) {
        const legacyPodName = legacyK8sPodNameFor(workspaceId)
        if (legacyPodName !== targetPodName) {
          const legacyRes = await k8sRequest('GET', `${nsBase}/pods/${encodeURIComponent(legacyPodName)}`)
          if (legacyRes.status !== 404) {
            targetPodName = legacyPodName
            inspectRes = legacyRes
          }
        }
      }
      if (inspectRes.status === 200) {
        const pod = parseJsonObject(inspectRes.body)
        if (!isOwnedK8sPod(pod, workspaceId)) {
          throw new Error(`Refusing to delete Kubernetes Pod ${targetPodName}: ownership label mismatch`)
        }
        const meta = pod['metadata'] !== null && typeof pod['metadata'] === 'object'
          ? pod['metadata'] as Record<string, unknown>
          : {}
        const labels = meta['labels'] !== null && typeof meta['labels'] === 'object'
          ? meta['labels'] as Record<string, unknown>
          : {}
        if (volumeRef === undefined && typeof labels[VOL_REF_LABEL] === 'string') {
          volumeRef = labels[VOL_REF_LABEL]
        }
        await deletePodAndWait(targetPodName)
      } else if (inspectRes.status !== 404) {
        throw new Error(`Kubernetes Pod remove inspect failed (${String(inspectRes.status)}): ${inspectRes.body}`)
      }
      if (opts?.removeVolume === true && volumeRef !== undefined && VOLUME_REF_RE.test(volumeRef)) {
        const pvcName = k8sPvcNameFor(volumeRef)
        const pvcInspect = await k8sRequest('GET', `${nsBase}/persistentvolumeclaims/${encodeURIComponent(pvcName)}`)
        if (pvcInspect.status === 404) return
        if (pvcInspect.status !== 200) {
          throw new Error(`Kubernetes PVC inspect failed (${String(pvcInspect.status)}): ${pvcInspect.body}`)
        }
        const pvc = parseJsonObject(pvcInspect.body)
        const pvcMeta = pvc['metadata'] !== null && typeof pvc['metadata'] === 'object'
          ? pvc['metadata'] as Record<string, unknown>
          : {}
        const pvcLabels = pvcMeta['labels'] !== null && typeof pvcMeta['labels'] === 'object'
          ? pvcMeta['labels'] as Record<string, unknown>
          : {}
        if (pvcLabels[WS_ID_LABEL] !== workspaceId) {
          throw new Error(`Refusing to delete PVC ${pvcName}: workspace label mismatch`)
        }
        const delPvc = await k8sRequest('DELETE', `${nsBase}/persistentvolumeclaims/${encodeURIComponent(pvcName)}`)
        if (delPvc.status !== 404 && (delPvc.status < 200 || delPvc.status >= 300)) {
          throw new Error(`Kubernetes PVC delete failed (${String(delPvc.status)}): ${delPvc.body}`)
        }
      }
    },

    async status(workspaceId: string): Promise<WorkspaceRuntimeStatus | null> {
      const podName = k8sPodNameFor(workspaceId)
      let res = await k8sRequest('GET', `${nsBase}/pods/${encodeURIComponent(podName)}`)
      if (res.status === 404) {
        const legacyPodName = legacyK8sPodNameFor(workspaceId)
        if (legacyPodName !== podName) {
          res = await k8sRequest('GET', `${nsBase}/pods/${encodeURIComponent(legacyPodName)}`)
        }
      }
      if (res.status === 404) return null
      if (res.status !== 200) {
        throw new Error(`Kubernetes Pod status failed (${String(res.status)}): ${res.body}`)
      }
      const pod = parseJsonObject(res.body)
      if (!isOwnedK8sPod(pod, workspaceId)) return null
      const meta = pod['metadata'] !== null && typeof pod['metadata'] === 'object'
        ? pod['metadata'] as Record<string, unknown>
        : {}
      const labels = meta['labels'] !== null && typeof meta['labels'] === 'object'
        ? meta['labels'] as Record<string, unknown>
        : {}
      const annotations = meta['annotations'] !== null && typeof meta['annotations'] === 'object'
        ? meta['annotations'] as Record<string, unknown>
        : {}
      const volRef = typeof labels[VOL_REF_LABEL] === 'string'
        ? labels[VOL_REF_LABEL]
        : defaultWorkspaceVolumeRef(workspaceId)
      const tenantId = typeof annotations[TENANT_ID_ANNOTATION] === 'string' && annotations[TENANT_ID_ANNOTATION] !== ''
        ? annotations[TENANT_ID_ANNOTATION]
        : undefined
      const createdMs = typeof meta['creationTimestamp'] === 'string' ? Date.parse(meta['creationTimestamp']) : Number.NaN
      const endpoints = extractPodEndpoints(pod, containerPort)
      return {
        workspaceId,
        status: endpoints.status,
        ...(typeof meta['uid'] === 'string' ? { containerId: meta['uid'] } : {}),
        ...(endpoints.internalEndpoint !== undefined ? { internalEndpoint: endpoints.internalEndpoint } : {}),
        ...(endpoints.vncInternalEndpoint !== undefined ? { vncInternalEndpoint: endpoints.vncInternalEndpoint } : {}),
        ...(endpoints.error !== undefined ? { error: endpoints.error } : {}),
        ...(endpoints.terminal === true ? { terminal: true } : {}),
        ...(tenantId !== undefined ? { tenantId } : {}),
        ...(Number.isFinite(createdMs) ? { createdAt: createdMs } : {}),
        volumeRef: volRef,
      }
    },

    async list(): Promise<WorkspaceRuntimeStatus[]> {
      const selector = encodeURIComponent(`${MANAGED_LABEL}=${MANAGED_VALUE},${COMPONENT_LABEL}=${COMPONENT_VALUE}`)
      const res = await k8sRequest('GET', `${nsBase}/pods?labelSelector=${selector}`)
      if (res.status !== 200) {
        throw new Error(`Kubernetes Pod list failed (${String(res.status)}): ${res.body}`)
      }
      const data = parseJsonObject(res.body)
      const items = Array.isArray(data['items']) ? data['items'] : []
      const out: WorkspaceRuntimeStatus[] = []
      for (const raw of items) {
        if (raw === null || typeof raw !== 'object') continue
        const pod = raw as Record<string, unknown>
        const meta = pod['metadata'] !== null && typeof pod['metadata'] === 'object'
          ? pod['metadata'] as Record<string, unknown>
          : {}
        const labels = meta['labels'] !== null && typeof meta['labels'] === 'object'
          ? meta['labels'] as Record<string, unknown>
          : {}
        const annotations = meta['annotations'] !== null && typeof meta['annotations'] === 'object'
          ? meta['annotations'] as Record<string, unknown>
          : {}
        const wsId = typeof labels[WS_ID_LABEL] === 'string' ? labels[WS_ID_LABEL] : undefined
        if (wsId === undefined) continue
        const volRef = typeof labels[VOL_REF_LABEL] === 'string'
          ? labels[VOL_REF_LABEL]
          : defaultWorkspaceVolumeRef(wsId)
        const tenantId = typeof annotations[TENANT_ID_ANNOTATION] === 'string' && annotations[TENANT_ID_ANNOTATION] !== ''
          ? annotations[TENANT_ID_ANNOTATION]
          : undefined
        const createdMs = typeof meta['creationTimestamp'] === 'string' ? Date.parse(meta['creationTimestamp']) : Number.NaN
        const endpoints = extractPodEndpoints(pod, containerPort)
        out.push({
          workspaceId: wsId,
          status: endpoints.status,
          ...(typeof meta['uid'] === 'string' ? { containerId: meta['uid'] } : {}),
          ...(endpoints.internalEndpoint !== undefined ? { internalEndpoint: endpoints.internalEndpoint } : {}),
          ...(endpoints.vncInternalEndpoint !== undefined ? { vncInternalEndpoint: endpoints.vncInternalEndpoint } : {}),
          ...(endpoints.error !== undefined ? { error: endpoints.error } : {}),
          ...(endpoints.terminal === true ? { terminal: true } : {}),
          ...(tenantId !== undefined ? { tenantId } : {}),
          ...(Number.isFinite(createdMs) ? { createdAt: createdMs } : {}),
          volumeRef: volRef,
        })
      }
      return out
    },

    async listVolumes(): Promise<WorkspaceVolumeInfo[]> {
      const selector = encodeURIComponent(`${MANAGED_LABEL}=${MANAGED_VALUE},${COMPONENT_LABEL}=${COMPONENT_VALUE}`)
      const res = await k8sRequest('GET', `${nsBase}/persistentvolumeclaims?labelSelector=${selector}`)
      if (res.status !== 200) {
        throw new Error(`Kubernetes PVC list failed (${String(res.status)}): ${res.body}`)
      }
      const data = parseJsonObject(res.body)
      const items = Array.isArray(data['items']) ? data['items'] : []
      const out: WorkspaceVolumeInfo[] = []
      for (const raw of items) {
        if (raw === null || typeof raw !== 'object') continue
        const pvc = raw as Record<string, unknown>
        const meta = pvc['metadata'] !== null && typeof pvc['metadata'] === 'object'
          ? pvc['metadata'] as Record<string, unknown>
          : {}
        const labels = meta['labels'] !== null && typeof meta['labels'] === 'object'
          ? meta['labels'] as Record<string, unknown>
          : {}
        const annotations = meta['annotations'] !== null && typeof meta['annotations'] === 'object'
          ? meta['annotations'] as Record<string, unknown>
          : {}
        const volRef = typeof labels[VOL_REF_LABEL] === 'string' ? labels[VOL_REF_LABEL] : ''
        if (!VOLUME_REF_RE.test(volRef)) continue
        const createdMs = typeof meta['creationTimestamp'] === 'string' ? Date.parse(meta['creationTimestamp']) : Number.NaN
        out.push({
          volumeRef: volRef,
          ...(typeof labels[WS_ID_LABEL] === 'string' && labels[WS_ID_LABEL] !== '' ? { workspaceId: labels[WS_ID_LABEL] } : {}),
          ...(typeof annotations[TENANT_ID_ANNOTATION] === 'string' && annotations[TENANT_ID_ANNOTATION] !== '' ? { tenantId: annotations[TENANT_ID_ANNOTATION] } : {}),
          ...(typeof annotations[USER_ID_ANNOTATION] === 'string' && annotations[USER_ID_ANNOTATION] !== '' ? { userId: annotations[USER_ID_ANNOTATION] } : {}),
          ...(Number.isFinite(createdMs) ? { createdAt: createdMs } : {}),
        })
      }
      return out
    },

    async removeVolume(volumeRef: string, expectedWorkspaceId?: string, expectedTenantId?: string): Promise<void> {
      if (!VOLUME_REF_RE.test(volumeRef)) {
        throw new Error(`Invalid volumeRef: ${volumeRef}`)
      }
      const pvcName = k8sPvcNameFor(volumeRef)
      const pvcInspect = await k8sRequest('GET', `${nsBase}/persistentvolumeclaims/${encodeURIComponent(pvcName)}`)
      if (pvcInspect.status === 404) return
      if (pvcInspect.status !== 200) {
        throw new Error(`Kubernetes PVC inspect failed (${String(pvcInspect.status)}): ${pvcInspect.body}`)
      }
      const pvc = parseJsonObject(pvcInspect.body)
      const pvcMeta = pvc['metadata'] !== null && typeof pvc['metadata'] === 'object'
        ? pvc['metadata'] as Record<string, unknown>
        : {}
      const pvcLabels = pvcMeta['labels'] !== null && typeof pvcMeta['labels'] === 'object'
        ? pvcMeta['labels'] as Record<string, unknown>
        : {}
      const pvcAnnotations = pvcMeta['annotations'] !== null && typeof pvcMeta['annotations'] === 'object'
        ? pvcMeta['annotations'] as Record<string, unknown>
        : {}
      if (pvcLabels[MANAGED_LABEL] !== MANAGED_VALUE) {
        throw new Error(`Refusing to delete PVC ${pvcName}: missing managed label`)
      }
      if (expectedWorkspaceId !== undefined && pvcLabels[WS_ID_LABEL] !== expectedWorkspaceId) {
        throw new Error(`Refusing to delete PVC ${pvcName}: workspace label mismatch`)
      }
      if (expectedTenantId !== undefined && pvcAnnotations[TENANT_ID_ANNOTATION] !== expectedTenantId) {
        throw new Error(`Refusing to delete PVC ${pvcName}: tenant annotation mismatch`)
      }
      const delPvc = await k8sRequest('DELETE', `${nsBase}/persistentvolumeclaims/${encodeURIComponent(pvcName)}`)
      if (delPvc.status !== 404 && (delPvc.status < 200 || delPvc.status >= 300)) {
        throw new Error(`Kubernetes PVC delete failed (${String(delPvc.status)}): ${delPvc.body}`)
      }
    },
  }
}
