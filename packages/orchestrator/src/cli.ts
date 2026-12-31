#!/usr/bin/env node
/**
 * Standalone entry point for `@dsmatrix/orchestrator`.
 * Mounts `/var/run/docker.sock` inside this isolated proxy only (never in `apps/server`).
 */

import { createDockerDriver } from './docker-driver.ts'
import { createKubernetesDriver } from './kubernetes-driver.ts'
import { createOrchestratorServer } from './server.ts'
import type { ContainerRuntimeDriver, ContainerRuntimeName, OrchestratorDriverName, OrchestratorServerConfig } from './types.ts'

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim()
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${String(min)} and ${String(max)}`)
  }
  return n
}

async function main(): Promise<void> {
  const token = process.env['DSMATRIX_ORCHESTRATOR_TOKEN']?.trim() ?? ''
  delete process.env['DSMATRIX_ORCHESTRATOR_TOKEN']
  if (Buffer.byteLength(token, 'utf8') < 32) {
    throw new Error('DSMATRIX_ORCHESTRATOR_TOKEN (>= 32 bytes) is required')
  }
  const runtimeRaw = (process.env['DSMATRIX_CONTAINER_RUNTIME']?.trim() || 'runc') as ContainerRuntimeName
  if (runtimeRaw !== 'runc' && runtimeRaw !== 'runsc') {
    throw new Error('DSMATRIX_CONTAINER_RUNTIME must be runc or runsc')
  }
  const allowedImages = (process.env['DSMATRIX_ORCHESTRATOR_ALLOWED_IMAGES'] ?? process.env['DSMATRIX_WEB_IMAGE'] ?? 'dsmatrix-web:latest')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const allowedRuntimeClassesRaw = process.env['DSMATRIX_ORCHESTRATOR_ALLOWED_RUNTIME_CLASSES']?.trim()
  const allowedRuntimeClasses = allowedRuntimeClassesRaw !== undefined && allowedRuntimeClassesRaw !== ''
    ? allowedRuntimeClassesRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined

  const returnHost = process.env['DSMATRIX_ORCHESTRATOR_RETURN_HOST']?.trim() || 'host.docker.internal'
  const rawBindHost = process.env['DSMATRIX_ORCHESTRATOR_BIND_HOST']?.trim()
  const bindHost = rawBindHost !== undefined && rawBindHost !== ''
    ? rawBindHost
    : (returnHost === 'host.docker.internal' ? 'auto' : '127.0.0.1')

  const config: OrchestratorServerConfig = {
    host: process.env['DSMATRIX_ORCHESTRATOR_HOST']?.trim() || '0.0.0.0',
    port: envInt('DSMATRIX_ORCHESTRATOR_PORT', 8091, 1, 65535),
    token,
    allowedImages,
    ...(allowedRuntimeClasses !== undefined ? { allowedRuntimeClasses } : {}),
    containerRuntime: runtimeRaw,
    execNetwork: process.env['DSMATRIX_EXEC_NETWORK']?.trim() || 'dsmatrix-exec-net',
    bindHost,
    returnHost,
    maxActiveContainers: envInt('DSMATRIX_ORCHESTRATOR_MAX_ACTIVE', 50, 1, 1000),
    maxMemoryBytes: envInt('DSMATRIX_ORCHESTRATOR_MAX_MEMORY_MB', 8192, 256, 65536) * 1024 * 1024,
    maxCpus: envInt('DSMATRIX_ORCHESTRATOR_MAX_CPUS', 8, 1, 64),
    maxDiskQuotaBytes: envInt('DSMATRIX_ORCHESTRATOR_MAX_DISK_MB', 20480, 256, 512000) * 1024 * 1024,
    maxPidsLimit: envInt('DSMATRIX_ORCHESTRATOR_MAX_PIDS', 512, 64, 4096),
    readyTimeoutMs: envInt('DSMATRIX_ORCHESTRATOR_READY_TIMEOUT_MS', 30000, 1000, 120000),
  }

  const driverNameRaw = (process.env['DSMATRIX_ORCHESTRATOR_DRIVER']?.trim().toLowerCase() || 'docker') as OrchestratorDriverName
  if (driverNameRaw !== 'docker' && driverNameRaw !== 'kubernetes') {
    throw new Error('DSMATRIX_ORCHESTRATOR_DRIVER must be docker or kubernetes')
  }

  const k8sAllowedRuntimeClassesRaw = process.env['DSMATRIX_K8S_ALLOWED_RUNTIME_CLASSES']?.trim()
  const k8sAllowedRuntimeClasses = k8sAllowedRuntimeClassesRaw !== undefined && k8sAllowedRuntimeClassesRaw !== ''
    ? k8sAllowedRuntimeClassesRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : allowedRuntimeClasses

  const driver: ContainerRuntimeDriver = driverNameRaw === 'kubernetes'
    ? createKubernetesDriver({
        ...(process.env['DSMATRIX_K8S_API_URL']?.trim() ? { apiBaseUrl: process.env['DSMATRIX_K8S_API_URL'].trim() } : {}),
        ...(process.env['DSMATRIX_K8S_NAMESPACE']?.trim() ? { namespace: process.env['DSMATRIX_K8S_NAMESPACE'].trim() } : {}),
        ...(process.env['DSMATRIX_K8S_STORAGE_CLASS']?.trim() ? { storageClassName: process.env['DSMATRIX_K8S_STORAGE_CLASS'].trim() } : {}),
        ...(process.env['DSMATRIX_K8S_RUNTIME_CLASS']?.trim() ? { runtimeClassName: process.env['DSMATRIX_K8S_RUNTIME_CLASS'].trim() } : {}),
        ...(k8sAllowedRuntimeClasses !== undefined ? { allowedRuntimeClasses: k8sAllowedRuntimeClasses } : {}),
        ...(process.env['DSMATRIX_K8S_TOKEN_FILE']?.trim() ? { tokenFile: process.env['DSMATRIX_K8S_TOKEN_FILE'].trim() } : {}),
        ...(process.env['DSMATRIX_K8S_CA_FILE']?.trim() ? { caFile: process.env['DSMATRIX_K8S_CA_FILE'].trim() } : {}),
        ...(process.env['DSMATRIX_K8S_WORKSPACE_SA']?.trim() ? { workspaceServiceAccount: process.env['DSMATRIX_K8S_WORKSPACE_SA'].trim() } : {}),
        containerRuntime: config.containerRuntime,
        readyTimeoutMs: config.readyTimeoutMs,
      })
    : ((): ContainerRuntimeDriver => {
        const volumeDriver = process.env['DSMATRIX_DOCKER_VOLUME_DRIVER']?.trim() || undefined
        const explicitSizeOpt = process.env['DSMATRIX_DOCKER_VOLUME_SIZE_OPT']?.trim() || undefined
        const volumeSizeOption = explicitSizeOpt ?? (volumeDriver !== undefined && volumeDriver !== 'local' ? 'size' : undefined)
        const storageOptRaw = process.env['DSMATRIX_DOCKER_STORAGE_OPT_SIZE']?.trim().toLowerCase()
        const storageOptSize = storageOptRaw === '1' || storageOptRaw === 'true'
        return createDockerDriver({
          socketPath: process.env['DOCKER_SOCKET_PATH']?.trim() || '/var/run/docker.sock',
          containerRuntime: config.containerRuntime,
          ...(allowedRuntimeClasses !== undefined ? { allowedRuntimeClasses } : {}),
          execNetwork: config.execNetwork,
          bindHost: config.bindHost,
          returnHost: config.returnHost,
          readyTimeoutMs: config.readyTimeoutMs,
          ...(volumeDriver !== undefined ? { volumeDriver } : {}),
          ...(volumeSizeOption !== undefined ? { volumeSizeOption } : {}),
          ...(storageOptSize ? { storageOptSize: true } : {}),
        })
      })()
  const handle = createOrchestratorServer(config, driver)
  const addr = await handle.listen()
  console.log(`[orchestrator] listening on ${addr} (driver=${driverNameRaw}, runtime=${config.containerRuntime}, network=${config.execNetwork}, images=${config.allowedImages.join(',')})`)

  let closing = false
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (closing) return
      closing = true
      void handle.close().finally(() => process.exit(0))
    })
  }
}

main().catch((err: unknown) => {
  console.error('[orchestrator]', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
